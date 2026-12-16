// The Sibilla terminal's tools. Every one is read-only toward money: no tool holds a key or
// signs a transaction. Trades are drafted as links into the app, where the person signs.
import { EXCHANGE_ABI, FEED_ABI } from "./abi.js";
import { listOutcomes } from "./hip4.js";
import {
  ONE,
  now,
  cachedBook,
  pricesOf,
  cents,
  pct,
  shapeMarket,
  notTradable,
  openMarketRows,
  withBooks,
  findMarkets,
  publicClient,
  MULTICALL3,
  tokens,
  score,
} from "./data.js";
import { polymarket, bestMatches } from "./venues.js";

const ZERO = /^0x0{40}$/;
const s = (type, description, extra = {}) => ({ type, description, ...extra });
const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });

function needOwner(ctx) {
  if (!ctx.owner) {
    throw new Error(`This tool needs your personal terminal key. Get one at ${ctx.origin}/terminal.html and use the MCP address it gives you.`);
  }
  return ctx.owner;
}

async function oneMarket(env, query) {
  const rows = await findMarkets(env, query, 1);
  if (!rows.length) throw new Error(`No Sibilla market matches "${query}". Try list_markets.`);
  return rows[0];
}

async function hourMid(env, marketId, t) {
  const row = await env.DB.prepare("SELECT mid, t FROM snapshots WHERE market_id = ? AND t <= ? ORDER BY t DESC LIMIT 1")
    .bind(marketId, t)
    .first();
  return row ? row.mid : null;
}

// ---------------------------------------------------------------- market tools

const listMarkets = {
  name: "list_markets",
  description: "List Sibilla's Yes/No markets (HIP-4 outcomes mirrored on Robinhood Chain) with the chance of Yes and the price to buy each side in USDG.",
  inputSchema: obj({
    status: s("string", "open (default) or all, which adds closed and settled markets", { enum: ["open", "all"] }),
    search: s("string", "Optional words to filter questions, e.g. 'BTC 95k'"),
  }),
  async run(env, a) {
    let rows;
    if (a.status === "all") {
      rows = (await env.DB.prepare("SELECT * FROM markets WHERE status != 'new' ORDER BY close_time DESC LIMIT 200").all()).results;
    } else rows = await openMarketRows(env, 100);
    if (a.search) {
      const w = tokens(a.search);
      rows = rows.filter((r) => score(w, r.question) > 0);
    }
    const items = (await withBooks(env, rows.slice(0, 40))).map(({ row, book }) => shapeMarket(row, book));
    return { count: items.length, prices: "USDG per share; a winning share pays 1 USDG; 2% fee per trade", markets: items };
  },
};

const getMarket = {
  name: "get_market",
  description: "Full detail for one market: question, close time, HIP-4 bid/ask, Sibilla's buy and sell prices, and how much the vault can take right now.",
  inputSchema: obj({ market: s("string", "Market id (0x…), HIP-4 outcome number, or words from the question") }, ["market"]),
  async run(env, a) {
    const r = await oneMarket(env, a.market);
    let book = null;
    if (r.status === "open" && r.close_time > now()) book = await cachedBook(env, r.outcome, 5);
    const p = pricesOf(book?.mid ?? null);
    let vault = null;
    if (!ZERO.test(env.EXCHANGE_ADDRESS || "0x0000000000000000000000000000000000000000")) {
      try {
        const c = publicClient(env);
        const read = (fn, args = []) => c.readContract({ address: env.EXCHANGE_ADDRESS, abi: EXCHANGE_ABI, functionName: fn, args });
        const [free, max, b] = await Promise.all([read("vaultFree"), read("maxExposure"), read("books", [r.market_id])]);
        vault = {
          freeLiquidity: Number(free) / 1e6,
          maxNetPositionShares: Number(max) / 1e6,
          vaultHoldsYes: Number(b[1]) / 1e6,
          vaultHoldsNo: Number(b[2]) / 1e6,
        };
      } catch (_) {}
    }
    return {
      ...shapeMarket(r, book),
      hip4: { bid: cents(book?.bid), ask: cents(book?.ask), mid: cents(book?.mid) },
      sibilla: { buyYes: cents(p.yesBuy), buyNo: cents(p.noBuy), sellYes: cents(p.yesSell), sellNo: cents(p.noSell) },
      vault,
    };
  },
};

const hip4Outcomes = {
  name: "hip4_outcomes",
  description: "Live HIP-4 outcome markets on Hyperliquid (the source Sibilla mirrors), with their Yes mid. Includes ones Sibilla has not opened yet.",
  inputSchema: obj({ search: s("string", "Optional words to filter, e.g. 'ETH'") }),
  async run(env, a) {
    let list = await listOutcomes(env);
    list = list.filter((o) => o.closeTime > now());
    if (a.search) {
      const w = tokens(a.search);
      list = list.filter((o) => score(w, o.question) > 0);
    }
    list = list.sort((x, y) => x.closeTime - y.closeTime).slice(0, 25);
    const out = await Promise.all(
      list.map(async (o) => {
        let mid = null;
        try {
          mid = (await cachedBook(env, o.outcome, 20)).mid;
        } catch (_) {}
        return { hip4Outcome: o.outcome, question: o.question, closesAt: new Date(o.closeTime * 1000).toISOString(), yesMid: cents(mid) };
      })
    );
    return { count: out.length, outcomes: out };
  },
};

const compareOdds = {
  name: "compare_odds",
  description: "Compare the price of Yes for one question across Sibilla, HIP-4 on Hyperliquid and Polymarket. Matching is by words, so check the questions really are the same before acting.",
  inputSchema: obj({ question: s("string", "What to look for, e.g. 'Bitcoin above 95,000 on Friday'") }, ["question"]),
  async run(env, a) {
    const ours = await findMarkets(env, a.question, 3);
    const sib = (await withBooks(env, ours)).map(({ row, book }) => ({
      venue: "Sibilla",
      question: row.question,
      yesPrice: cents(pricesOf(book?.mid ?? null).yesBuy),
      hip4Mid: cents(book?.mid ?? null),
      closesAt: new Date(row.close_time * 1000).toISOString(),
      marketId: row.market_id,
      ...(notTradable(book) ? { notTradableNow: notTradable(book) } : {}),
    }));
    let hip = [];
    try {
      const outs = bestMatches(await listOutcomes(env), a.question, 3);
      hip = await Promise.all(
        outs.map(async (o) => ({
          venue: "HIP-4 (Hyperliquid)",
          question: o.question,
          yesMid: cents((await cachedBook(env, o.outcome, 20)).mid),
          closesAt: new Date(o.closeTime * 1000).toISOString(),
        }))
      );
    } catch (_) {}
    const poly = bestMatches(await polymarket(env), a.question, 3);
    const all = [...sib, ...hip, ...poly];
    return {
      note: "Sibilla's yesPrice is what you pay to buy Yes here (HIP-4 mid + 1¢, before the 2% fee). Other venues show their own Yes price. Questions are matched by words; confirm they are identical.",
      results: all,
      found: { sibilla: sib.length, hip4: hip.length, polymarket: poly.length },
    };
  },
};

const hedge = {
  name: "hedge",
  description: "Find outcome markets that protect a position in an asset (BTC, ETH, SOL or a stock token like TSLA). For a long position the protecting side pays if the price ends BELOW a level; for a short, ABOVE.",
  inputSchema: obj(
    {
      asset: s("string", "Asset symbol, e.g. BTC, ETH, TSLA"),
      direction: s("string", "Your position: long (default) or short", { enum: ["long", "short"] }),
      protect_usdg: s("number", "Optional: how many USDG you want paid out if the bad case happens"),
    },
    ["asset"]
  ),
  async run(env, a) {
    const sym = String(a.asset).toUpperCase().replace(/^XYZ:/, "");
    const rows = (await openMarketRows(env, 100)).filter((r) => score(tokens(sym), r.question) > 0);
    const long = a.direction !== "short";
    const items = (await withBooks(env, rows.slice(0, 15))).map(({ row, book }) => {
      const p = pricesOf(book?.mid ?? null);
      // "Will X be above K": long holders want No (pays below K); shorts want Yes
      const side = long ? "No" : "Yes";
      const price = long ? p.noBuy : p.yesBuy;
      const shares = a.protect_usdg && price ? a.protect_usdg : null;
      return {
        marketId: row.market_id,
        question: row.question,
        closesAt: new Date(row.close_time * 1000).toISOString(),
        buySide: side,
        pricePerShare: cents(price),
        costToProtect: shares ? Math.round(shares * (price / ONE) * 1.02 * 100) / 100 : null,
        ...(row.kind === "stock" ? { settlesOn: `the Hyperliquid ${row.underlying} perp price (average of the last 60-90 seconds before closing), not the price of a Robinhood Stock Token; the two can differ` } : {}),
        paysIf: long ? "the price ends below the level in the question" : "the price ends above the level in the question",
        ...(notTradable(book) ? { notTradableNow: notTradable(book) } : {}),
      };
    });
    return {
      asset: sym,
      position: long ? "long" : "short",
      howItWorks: `Buying ${long ? "No" : "Yes"} pays 1 USDG per share if the bad case for your ${long ? "long" : "short"} happens, and 0 otherwise. Cost includes the 2% fee.`,
      candidates: items,
      none: items.length ? undefined : `No open Sibilla market on ${sym} right now. hip4_outcomes may show upcoming ones.`,
    };
  },
};

const closingSoon = {
  name: "closing_soon",
  description: "Markets that close within the next hours, with their current chance of Yes.",
  inputSchema: obj({ hours: s("number", "Window in hours, default 24") }),
  async run(env, a) {
    const h = Math.min(Math.max(Number(a.hours) || 24, 1), 24 * 14);
    const rows = (await openMarketRows(env, 100)).filter((r) => r.close_time <= now() + h * 3600);
    return { withinHours: h, markets: (await withBooks(env, rows)).map(({ row, book }) => shapeMarket(row, book)) };
  },
};

const brief = {
  name: "brief",
  description: "What moved: the biggest changes in the chance of Yes over the last hours, markets closing soon, and newly opened markets.",
  inputSchema: obj({ hours: s("number", "Look back this many hours, default 24") }),
  async run(env, a) {
    const h = Math.min(Math.max(Number(a.hours) || 24, 1), 24 * 7);
    const rows = await openMarketRows(env, 100);
    const withB = await withBooks(env, rows);
    const since = now() - h * 3600;
    const moves = [];
    for (const { row, book } of withB) {
      if (book?.mid == null) continue;
      const then = await hourMid(env, row.market_id, since);
      if (then == null) continue;
      moves.push({ question: row.question, from: pct(then), to: pct(book.mid), changePts: pct(book.mid) - pct(then), marketId: row.market_id });
    }
    moves.sort((x, y) => Math.abs(y.changePts) - Math.abs(x.changePts));
    const closing = withB.filter(({ row }) => row.close_time <= now() + 24 * 3600).map(({ row, book }) => shapeMarket(row, book));
    const fresh = rows.filter((r) => (r.updated_at || 0) >= since).map((r) => r.question);
    return {
      lookbackHours: h,
      biggestMoves: moves.slice(0, 8),
      closingWithin24h: closing.slice(0, 10),
      newlyOpened: fresh.slice(0, 10),
      note: moves.length ? undefined : "Price history builds up hourly after deployment; moves appear once there is history.",
    };
  },
};

const myPositions = {
  name: "my_positions",
  description: "Shares held in Sibilla markets and open parlays for a wallet (yours by default), with what each is worth and what can be redeemed now.",
  inputSchema: obj({ wallet: s("string", "Wallet address; defaults to the wallet that owns your key") }),
  async run(env, a, ctx) {
    const wallet = a.wallet || needOwner(ctx);
    if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) throw new Error("wallet must be a 0x address");
    if (ZERO.test(env.EXCHANGE_ADDRESS || "0x0000000000000000000000000000000000000000")) throw new Error("Contracts are not deployed yet.");
    const c = publicClient(env);
    const { results } = await env.DB.prepare(
      "SELECT * FROM markets WHERE status != 'new' AND close_time > ? ORDER BY close_time DESC LIMIT 120"
    )
      .bind(now() - 30 * 86400)
      .all();
    // One Multicall3 eth_call per phase instead of one RPC call per read: a call per market
    // exceeds the Worker subrequest limit and the public RPC rate limit after a few days of markets.
    const multi = (contracts) =>
      c.multicall({ contracts, allowFailure: false, multicallAddress: MULTICALL3, batchSize: 100_000 });
    const ex = (fn, r) => ({ address: env.EXCHANGE_ADDRESS, abi: EXCHANGE_ABI, functionName: fn, args: [r.market_id, wallet] });
    const bal = await multi(results.flatMap((r) => [ex("yesOf", r), ex("noOf", r)]));
    const held = results
      .map((r, i) => ({ r, y: bal[2 * i], n: bal[2 * i + 1] }))
      .filter((h) => h.y !== 0n || h.n !== 0n);
    const res = held.length
      ? await multi(held.map(({ r }) => ({ address: env.FEED_ADDRESS, abi: FEED_ABI, functionName: "resultOf", args: [r.market_id] })))
      : [];
    const pos = [];
    await Promise.all(
      held.map(async ({ r, y, n }, i) => {
        const [final, f] = res[i];
        let worth = null;
        if (final) worth = (Number(y) * Number(f) + Number(n) * (ONE - Number(f))) / ONE / 1e6;
        else if (r.close_time > now()) {
          try {
            const mid = (await cachedBook(env, r.outcome)).mid;
            if (mid != null) worth = (Number(y) * mid + Number(n) * (ONE - mid)) / ONE / 1e6;
          } catch (_) {}
        }
        pos.push({
          question: r.question,
          marketId: r.market_id,
          yesShares: Number(y) / 1e6,
          noShares: Number(n) / 1e6,
          worthNowUsdg: worth == null ? null : Math.round(worth * 100) / 100,
          state: final ? "final: redeem now" : r.close_time > now() ? "open" : "closed, waiting for result",
        });
      })
    );
    return { wallet, positions: pos, redeemable: pos.filter((p) => p.state.startsWith("final")).length };
  },
};

const draftTrade = {
  name: "draft_trade",
  description: "Prepare a trade for the person to sign. Returns the price right now and a link that opens the Sibilla app with the trade filled in. Nothing is sent until they sign in their wallet.",
  inputSchema: obj(
    {
      market: s("string", "Market id, HIP-4 outcome number, or words from the question"),
      side: s("string", "yes or no", { enum: ["yes", "no"] }),
      action: s("string", "buy (default) or sell", { enum: ["buy", "sell"] }),
      amount: s("number", "For buy: USDG to spend on shares. For sell: number of shares."),
    },
    ["market", "side", "amount"]
  ),
  async run(env, a, ctx) {
    const r = await oneMarket(env, a.market);
    if (r.status !== "open" || r.close_time <= now()) throw new Error("That market is closed.");
    const book = await cachedBook(env, r.outcome, 5);
    const blocked = notTradable(book);
    if (blocked) throw new Error(`${r.question}: not tradable now. ${blocked}`);
    const p = pricesOf(book.mid);
    const buy = a.action !== "sell";
    const price = a.side === "yes" ? (buy ? p.yesBuy : p.yesSell) : buy ? p.noBuy : p.noSell;
    const amt = Number(a.amount);
    const shares = buy ? amt / (price / ONE) : amt;
    const gross = buy ? amt : amt * (price / ONE);
    // check the person's own rules, if they saved any
    let rules = [];
    if (ctx.owner) {
      rules = (
        await env.DB.prepare("SELECT id, text FROM memory WHERE owner = ? ORDER BY created_at DESC LIMIT 20").bind(ctx.owner).all()
      ).results;
    }
    const link = `${ctx.origin}/app.html?market=${r.market_id}&side=${a.side}&mode=${buy ? "buy" : "sell"}&amt=${amt}`;
    return {
      question: r.question,
      action: `${buy ? "Buy" : "Sell"} ${a.side === "yes" ? "Yes" : "No"}`,
      pricePerShare: cents(price),
      shares: Math.round(shares * 100) / 100,
      fee2pct: Math.round(gross * 0.02 * 100) / 100,
      totalUsdg: buy ? Math.round(gross * 1.02 * 100) / 100 : undefined,
      receiveUsdg: buy ? undefined : Math.round(gross * 0.98 * 100) / 100,
      paysIfRight: buy ? Math.round(shares * 100) / 100 : undefined,
      openToSign: link,
      yourSavedRules: rules.length ? rules.map((x) => x.text) : undefined,
      note: "Prices refresh when the app fetches a signed quote (valid 45 seconds). Check the rules above before signing.",
    };
  },
};

// ---------------------------------------------------------------- memory

const memoryAdd = {
  name: "memory_add",
  description: "Save a rule or fact to the person's terminal memory, e.g. 'never more than 5 USDG per market'. Kept in their Sibilla account.",
  inputSchema: obj({ text: s("string", "The rule or fact, in their words"), tags: s("string", "Optional comma-separated tags, e.g. 'risk,btc'") }, ["text"]),
  async run(env, a, ctx) {
    const owner = needOwner(ctx);
    const text = String(a.text).slice(0, 1000);
    const r = await env.DB.prepare("INSERT INTO memory (owner, text, tags, created_at) VALUES (?, ?, ?, ?)")
      .bind(owner, text, String(a.tags || "").slice(0, 200), now())
      .run();
    return { saved: true, id: r.meta?.last_row_id, text };
  },
};

const memorySearch = {
  name: "memory_search",
  description: "Read back the person's saved rules and facts, optionally filtered by words or a tag.",
  inputSchema: obj({ query: s("string", "Optional words"), tag: s("string", "Optional tag") }),
  async run(env, a, ctx) {
    const owner = needOwner(ctx);
    const { results } = await env.DB.prepare("SELECT id, text, tags, created_at FROM memory WHERE owner = ? ORDER BY created_at DESC LIMIT 200")
      .bind(owner)
      .all();
    let list = results;
    if (a.tag) list = list.filter((m) => m.tags.split(",").map((t) => t.trim().toLowerCase()).includes(String(a.tag).toLowerCase()));
    if (a.query) {
      const w = tokens(a.query);
      list = list.filter((m) => score(w, m.text + " " + m.tags) > 0);
    }
    return { count: list.length, items: list.map((m) => ({ id: m.id, text: m.text, tags: m.tags, saved: new Date(m.created_at * 1000).toISOString() })) };
  },
};

const memoryDelete = {
  name: "memory_delete",
  description: "Delete one saved rule or fact by its id.",
  inputSchema: obj({ id: s("number", "The id from memory_search") }, ["id"]),
  async run(env, a, ctx) {
    const owner = needOwner(ctx);
    const r = await env.DB.prepare("DELETE FROM memory WHERE id = ? AND owner = ?").bind(Number(a.id), owner).run();
    return { deleted: (r.meta?.changes || 0) > 0 };
  },
};

// ---------------------------------------------------------------- vault documents

const vaultSave = {
  name: "vault_save",
  description: "Save a document (a research note, a trade journal, a market review) to the person's vault. Saving the same name again keeps the old version.",
  inputSchema: obj({ name: s("string", "Document name, e.g. 'journal' or 'btc-thesis'"), body: s("string", "The full text") }, ["name", "body"]),
  async run(env, a, ctx) {
    const owner = needOwner(ctx);
    const name = String(a.name).trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 60);
    if (!name) throw new Error("name is empty");
    const last = await env.DB.prepare("SELECT MAX(version) AS v FROM docs WHERE owner = ? AND name = ?").bind(owner, name).first();
    const version = (last?.v || 0) + 1;
    await env.DB.prepare("INSERT INTO docs (owner, name, version, body, source, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(owner, name, version, String(a.body).slice(0, 100_000), ctx.client || "terminal", now())
      .run();
    return { saved: name, version };
  },
};

const vaultRead = {
  name: "vault_read",
  description: "Read a document from the person's vault (latest version unless one is given). With no name, lists their documents.",
  inputSchema: obj({ name: s("string", "Document name"), version: s("number", "Optional version") }),
  async run(env, a, ctx) {
    const owner = needOwner(ctx);
    if (!a.name) {
      const { results } = await env.DB.prepare(
        "SELECT name, MAX(version) AS versions, MAX(created_at) AS updated FROM docs WHERE owner = ? GROUP BY name ORDER BY updated DESC"
      )
        .bind(owner)
        .all();
      return { documents: results.map((d) => ({ name: d.name, versions: d.versions, updated: new Date(d.updated * 1000).toISOString() })) };
    }
    const name = String(a.name).trim().toLowerCase();
    const row = a.version
      ? await env.DB.prepare("SELECT * FROM docs WHERE owner = ? AND name = ? AND version = ?").bind(owner, name, Number(a.version)).first()
      : await env.DB.prepare("SELECT * FROM docs WHERE owner = ? AND name = ? ORDER BY version DESC LIMIT 1").bind(owner, name).first();
    if (!row) throw new Error(`No document "${name}"`);
    return { name: row.name, version: row.version, saved: new Date(row.created_at * 1000).toISOString(), body: row.body };
  },
};

const vaultVersions = {
  name: "vault_versions",
  description: "List every saved version of one vault document and where it came from.",
  inputSchema: obj({ name: s("string", "Document name") }, ["name"]),
  async run(env, a, ctx) {
    const owner = needOwner(ctx);
    const { results } = await env.DB.prepare(
      "SELECT version, source, created_at, LENGTH(body) AS chars FROM docs WHERE owner = ? AND name = ? ORDER BY version DESC"
    )
      .bind(owner, String(a.name).trim().toLowerCase())
      .all();
    return { name: a.name, versions: results.map((v) => ({ version: v.version, from: v.source, chars: v.chars, saved: new Date(v.created_at * 1000).toISOString() })) };
  },
};

// ---------------------------------------------------------------- agents

const agentCreate = {
  name: "agent_create",
  description:
    "Create an agent that runs on a schedule on Sibilla's server and writes notes. Kinds: 'alert' notes when the chance of Yes moves by threshold_points or more; 'watch' notes new markets matching words; 'brief' writes a daily summary. Agents write notes; every trade stays with the person's own wallet.",
  inputSchema: obj(
    {
      goal: s("string", "What the agent is for, in the person's words"),
      kind: s("string", "alert | watch | brief", { enum: ["alert", "watch", "brief"] }),
      schedule: s("string", "hourly (default for alert/watch) or daily", { enum: ["hourly", "daily"] }),
      market: s("string", "For alert: one market (id, outcome number or words). Leave empty to watch all open markets."),
      threshold_points: s("number", "For alert: move in percentage points that triggers a note, default 10"),
      words: s("string", "For watch: words new markets must contain, e.g. 'ETH'"),
    },
    ["goal", "kind"]
  ),
  async run(env, a, ctx) {
    const owner = needOwner(ctx);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM agents WHERE owner = ? AND status = 'active'").bind(owner).first();
    if (count.n >= 10) throw new Error("You already have 10 active agents. Pause one first.");
    const params = {};
    if (a.kind === "alert") {
      params.threshold = Math.min(Math.max(Number(a.threshold_points) || 10, 1), 90);
      if (a.market) params.marketId = (await oneMarket(env, a.market)).market_id;
    }
    if (a.kind === "watch") {
      if (!a.words) throw new Error("A watch agent needs words to look for.");
      params.words = String(a.words).slice(0, 100);
    }
    const schedule = a.schedule || (a.kind === "brief" ? "daily" : "hourly");
    const r = await env.DB.prepare(
      "INSERT INTO agents (owner, goal, kind, params, schedule, status, last_run, created_at) VALUES (?, ?, ?, ?, ?, 'active', 0, ?)"
    )
      .bind(owner, String(a.goal).slice(0, 300), a.kind, JSON.stringify(params), schedule, now())
      .run();
    return { created: true, agentId: r.meta?.last_row_id, kind: a.kind, schedule, params, note: "It runs on the next keeper cycle (every 5 minutes it checks which agents are due)." };
  },
};

const agentList = {
  name: "agent_list",
  description: "List the person's agents with their goal, schedule, status and last run.",
  inputSchema: obj({}),
  async run(env, a, ctx) {
    const owner = needOwner(ctx);
    const { results } = await env.DB.prepare("SELECT * FROM agents WHERE owner = ? ORDER BY created_at DESC").bind(owner).all();
    return {
      agents: results.map((g) => ({
        id: g.id,
        goal: g.goal,
        kind: g.kind,
        schedule: g.schedule,
        status: g.status,
        params: JSON.parse(g.params || "{}"),
        lastRun: g.last_run ? new Date(g.last_run * 1000).toISOString() : null,
      })),
    };
  },
};

const agentNotes = {
  name: "agent_notes",
  description: "Read the notes an agent has written (newest first).",
  inputSchema: obj({ agent_id: s("number", "Agent id"), limit: s("number", "How many, default 20") }, ["agent_id"]),
  async run(env, a, ctx) {
    const owner = needOwner(ctx);
    const { results } = await env.DB.prepare(
      "SELECT text, by, created_at FROM agent_notes WHERE agent_id = ? AND owner = ? ORDER BY created_at DESC LIMIT ?"
    )
      .bind(Number(a.agent_id), owner, Math.min(Number(a.limit) || 20, 100))
      .all();
    return { agentId: a.agent_id, notes: results.map((n) => ({ by: n.by, text: n.text, at: new Date(n.created_at * 1000).toISOString() })) };
  },
};

const agentNote = {
  name: "agent_note",
  description: "Add the person's own note to an agent's log, e.g. what they decided after an alert.",
  inputSchema: obj({ agent_id: s("number", "Agent id"), text: s("string", "The note") }, ["agent_id", "text"]),
  async run(env, a, ctx) {
    const owner = needOwner(ctx);
    const g = await env.DB.prepare("SELECT id FROM agents WHERE id = ? AND owner = ?").bind(Number(a.agent_id), owner).first();
    if (!g) throw new Error("No such agent");
    await env.DB.prepare("INSERT INTO agent_notes (agent_id, owner, text, by, created_at) VALUES (?, ?, ?, 'user', ?)")
      .bind(g.id, owner, String(a.text).slice(0, 2000), now())
      .run();
    return { saved: true };
  },
};

const agentPause = {
  name: "agent_pause",
  description: "Pause or resume an agent.",
  inputSchema: obj({ agent_id: s("number", "Agent id"), paused: s("boolean", "true to pause, false to resume") }, ["agent_id", "paused"]),
  async run(env, a, ctx) {
    const owner = needOwner(ctx);
    const r = await env.DB.prepare("UPDATE agents SET status = ? WHERE id = ? AND owner = ?")
      .bind(a.paused ? "paused" : "active", Number(a.agent_id), owner)
      .run();
    return { updated: (r.meta?.changes || 0) > 0, status: a.paused ? "paused" : "active" };
  },
};

export const TOOLS = [
  listMarkets,
  getMarket,
  hip4Outcomes,
  compareOdds,
  hedge,
  closingSoon,
  brief,
  myPositions,
  draftTrade,
  memoryAdd,
  memorySearch,
  memoryDelete,
  vaultSave,
  vaultRead,
  vaultVersions,
  agentCreate,
  agentList,
  agentNotes,
  agentNote,
  agentPause,
];
