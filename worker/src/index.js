// Sibilla signer bot + API + website, as one Cloudflare Worker.
//
//  GET  /api/config         addresses and chain settings for the web app
//  GET  /api/markets        markets mirrored from HIP-4, with live mids  (?status=all for closed ones)
//  GET  /api/quote?market=  a signed HIP-4 mid for one market, valid 45 seconds onchain
//  GET  /api/stocks         Robinhood Stock Tokens the app looks for in a wallet (addresses only)
//  GET  /api/health         what the keeper did last
//  GET  /api/events         vault log and parlay openings, copied from the chain by the keeper
//  GET  /api/key/message    the text a wallet signs to get a terminal key
//  POST /api/key            exchange that signature for a key (shown once)
//  POST /mcp/<key>          the terminal as an MCP server (also /mcp/public, market tools only)
//  cron every 5 minutes     open new markets, post results, finalize, settle the vault
//  everything else          the website in /public

import { listOutcomes, yesBook, settledFraction, ONE } from "./hip4.js";
import { cachedBook } from "./data.js";
import { stockList, STOCK_CHAIN_RPC } from "./stocks.js";
import { handleMcp } from "./mcp.js";
import { keyMessage, issueKey, ownerOfKey, revokeKey } from "./auth.js";
import { snapshotMids, runAgents } from "./agents.js";
import { indexEvents, apiEvents } from "./events.js";
import {
  clients,
  marketIdOf,
  signQuote,
  openMarketOnchain,
  proposeResultOnchain,
  finalizeOnchain,
  settleVaultOnchain,
  marketState,
  signerAccount,
} from "./chain.js";

const CHALLENGE_WINDOW = 24 * 3600;
const MIN_MID = 20_000; // 2 cents: below this, buying No would cost more than 99 cents
const MAX_MID = 980_000;
const MAX_SPREAD = 100_000; // refuse to quote when the HIP-4 book is wider than 10 cents
const QUOTE_CUTOFF = 60; // stop quoting a minute before close
// A stock market is only opened when its HIP-4 book is usable, stricter than for quoting.
const STOCK_OPEN = { maxSpread: 60_000, minMid: 100_000, maxMid: 900_000, maxLead: 8 * 86400, perUnderlying: 2, checksPerRun: 5, perRun: 2 };
const RESULT_DELAY = 120; // post results a couple of minutes after close, once blocks have moved on

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    },
  });

const now = () => Math.floor(Date.now() / 1000);
const num = (v, d) => (v === undefined || v === null || v === "" ? d : Number(v));

// ---------------------------------------------------------------- database

async function setMeta(env, k, v) {
  await env.DB.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
    .bind(k, JSON.stringify(v))
    .run();
}

async function getMeta(env, k) {
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k = ?").bind(k).first();
  return row ? JSON.parse(row.v) : null;
}

async function marketRow(env, marketId) {
  return env.DB.prepare("SELECT * FROM markets WHERE market_id = ?").bind(marketId).first();
}

async function setStatus(env, marketId, status, extra = {}) {
  const fields = ["status = ?", "updated_at = ?"];
  const values = [status, now()];
  for (const [k, v] of Object.entries(extra)) {
    fields.push(`${k} = ?`);
    values.push(v);
  }
  values.push(marketId);
  await env.DB.prepare(`UPDATE markets SET ${fields.join(", ")} WHERE market_id = ?`)
    .bind(...values)
    .run();
}

// ---------------------------------------------------------------- API

async function apiConfig(env) {
  return json({
    name: env.PROJECT_NAME || "Sibilla",
    ticker: env.TOKEN_TICKER || "SIBILLA",
    tokenAddress: env.TOKEN_ADDRESS || null,
    chainId: Number(env.CHAIN_ID),
    chainName: env.CHAIN_NAME || "Robinhood Chain",
    rpcUrl: env.PUBLIC_RPC_URL || env.RPC_URL,
    explorer: env.EXPLORER_URL || "https://robinhoodchain.blockscout.com",
    feed: env.FEED_ADDRESS,
    exchange: env.EXCHANGE_ADDRESS,
    usd: env.USD_ADDRESS,
    usdSymbol: env.USD_SYMBOL || "USDG",
    deployBlock: num(env.DEPLOY_BLOCK, 0),
    teamWallet: env.TEAM_WALLET || null,
    vaultRule: env.VAULT_RULE || null,
    testnet: env.TESTNET === "1",
    stocks: num(env.MAX_STOCK_MARKETS, 0) > 0,
  });
}

async function apiMarkets(env, url) {
  const all = url.searchParams.get("status") === "all";
  const q = all
    ? "SELECT m.*, i.kind, i.underlying, i.level FROM markets m LEFT JOIN market_info i ON i.market_id = m.market_id WHERE m.status != 'new' ORDER BY m.close_time DESC LIMIT 200"
    : "SELECT m.*, i.kind, i.underlying, i.level FROM markets m LEFT JOIN market_info i ON i.market_id = m.market_id WHERE m.status = 'open' AND m.close_time > ? ORDER BY m.close_time ASC LIMIT 100";
  const stmt = all ? env.DB.prepare(q) : env.DB.prepare(q).bind(now());
  const { results } = await stmt.all();
  const out = await Promise.all(
    results.map(async (r) => {
      let book = null;
      if (r.status === "open" && r.close_time > now()) {
        try {
          book = await cachedBook(env, r.outcome);
        } catch (_) {}
      }
      return {
        marketId: r.market_id,
        outcome: r.outcome,
        question: r.question,
        closeTime: r.close_time,
        status: r.status,
        yesFraction: r.yes_fraction,
        kind: r.kind || "crypto",
        underlying: r.underlying || null,
        level: r.level == null ? null : Number(r.level),
        mid: book?.mid ?? null,
        bid: book?.bid ?? null,
        ask: book?.ask ?? null,
      };
    })
  );
  return json({ markets: out, at: now() });
}

async function apiQuote(env, url) {
  const marketId = url.searchParams.get("market");
  if (!marketId || !/^0x[0-9a-fA-F]{64}$/.test(marketId)) return json({ error: "market must be a 32-byte hex id" }, 400);
  const r = await marketRow(env, marketId.toLowerCase());
  if (!r || r.status !== "open") return json({ error: "market is not open" }, 404);
  if (r.close_time - now() < QUOTE_CUTOFF) return json({ error: "market is closing" }, 409);
  const book = await yesBook(env, r.outcome); // always fresh for a signed quote
  if (book.mid == null) return json({ error: "HIP-4 book has no two sides right now" }, 503);
  if (book.spread > MAX_SPREAD) return json({ error: "HIP-4 book is too wide to quote" }, 503);
  if (book.mid < MIN_MID || book.mid > MAX_MID) return json({ error: "price too close to 0 or 1 to trade" }, 409);
  const timestamp = now() - 1;
  const sig = await signQuote(env, r.market_id, book.mid, timestamp);
  return json({ marketId: r.market_id, mid: book.mid, timestamp, sig, bid: book.bid, ask: book.ask });
}

// ---------------------------------------------------------------- keeper

/**
 * Picks a few stock markets worth opening. Many HIP-4 stock books are empty or one-sided, so the
 * book is checked first; the ones that pass are saved as 'new' and opened by the normal step.
 * Off unless MAX_STOCK_MARKETS is above 0.
 */
export async function admitStocks(env, outcomes, t, log) {
  const max = num(env.MAX_STOCK_MARKETS, 0);
  if (!(max > 0)) return;
  const { results: have } = await env.DB.prepare(
    "SELECT m.market_id, m.question, i.underlying FROM markets m JOIN market_info i ON i.market_id = m.market_id WHERE i.kind = 'stock' AND m.status IN ('new', 'open') AND m.close_time > ?"
  )
    .bind(t)
    .all();
  if (have.length >= max) return;
  const ids = new Set(have.map((r) => r.market_id));
  // two venues can list the same question with slightly different price sources: keep only one
  const questions = new Set(have.map((r) => r.question));
  const count = {};
  for (const r of have) count[r.underlying] = (count[r.underlying] || 0) + 1;
  const minLead = num(env.MIN_LEAD_SECONDS, 3600);
  const list = outcomes.filter(
    (o) =>
      o.cls === "stock" &&
      o.closeTime >= t + minLead &&
      o.closeTime <= t + STOCK_OPEN.maxLead &&
      !ids.has(marketIdOf(o.outcome).toLowerCase()) &&
      !questions.has(o.question) &&
      (count[o.underlying] || 0) < STOCK_OPEN.perUnderlying
  );
  list.sort((a, b) => a.outcome - b.outcome);
  // start at a different place each run, so thin books at the front do not block the others
  const start = list.length ? (Math.floor(t / 300) * STOCK_OPEN.checksPerRun) % list.length : 0;
  let added = 0;
  for (let i = 0; i < Math.min(STOCK_OPEN.checksPerRun, list.length); i++) {
    if (added >= STOCK_OPEN.perRun || have.length + added >= max) break;
    const o = list[(start + i) % list.length];
    if (questions.has(o.question) || (count[o.underlying] || 0) >= STOCK_OPEN.perUnderlying) continue;
    let book;
    try {
      book = await yesBook(env, o.outcome);
    } catch (_) {
      continue;
    }
    if (book.mid == null || book.spread > STOCK_OPEN.maxSpread || book.mid < STOCK_OPEN.minMid || book.mid > STOCK_OPEN.maxMid) continue;
    const id = marketIdOf(o.outcome).toLowerCase();
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO market_info (market_id, kind, underlying, level) VALUES (?, 'stock', ?, ?)").bind(id, o.underlying, String(o.level)),
      env.DB.prepare(
        "INSERT OR IGNORE INTO markets (market_id, outcome, question, close_time, status, updated_at) VALUES (?, ?, ?, ?, 'new', ?)"
      ).bind(id, o.outcome, o.question, o.closeTime, t),
    ]);
    questions.add(o.question);
    count[o.underlying] = (count[o.underlying] || 0) + 1;
    added++;
    log.push(`stock ${o.underlying} ${o.outcome} picked`);
  }
}

export async function runKeeper(env) {
  const log = [];
  const t = now();
  const c = clients(env);
  const maxOpenPerRun = num(env.MAX_OPEN_PER_RUN, 5);
  const maxOpen = num(env.MAX_OPEN_MARKETS, 60);
  const minLead = num(env.MIN_LEAD_SECONDS, 3600);
  const maxLead = num(env.MAX_LEAD_SECONDS, 31 * 86400);

  // Results and payouts come first: a Worker run has a limited number of outgoing requests, and opening
  // several markets can use them all up.
  // 1. post results of closed markets
  {
    const { results } = await env.DB.prepare(
      "SELECT * FROM markets WHERE status = 'open' AND close_time <= ? ORDER BY close_time ASC LIMIT 20"
    )
      .bind(t - RESULT_DELAY)
      .all();
    for (const r of results) {
      try {
        const f = await settledFraction(env, r.outcome);
        if (f == null) {
          log.push(`waiting for HIP-4 result of ${r.outcome}`);
          continue;
        }
        const st = await marketState(env, c, r.market_id);
        if (st.finalized) {
          await setStatus(env, r.market_id, "final", { yes_fraction: st.yesFraction });
          continue;
        }
        if (!st.hasProposal) await proposeResultOnchain(env, c, r.market_id, f);
        await setStatus(env, r.market_id, "proposed", { yes_fraction: f, proposed_at: now() });
        log.push(`result ${r.outcome} = ${f / ONE}`);
      } catch (e) {
        log.push(`result ${r.outcome} failed: ${e.shortMessage || e.message}`);
      }
    }
  }

  // 2. finalize after the 24h window, then settle the vault's side
  {
    const { results } = await env.DB.prepare(
      "SELECT * FROM markets WHERE status = 'proposed' AND proposed_at <= ? LIMIT 20"
    )
      .bind(t - CHALLENGE_WINDOW - 30)
      .all();
    for (const r of results) {
      try {
        const st = await marketState(env, c, r.market_id);
        if (!st.hasProposal && !st.finalized) {
          // someone challenged: go back and post again
          await setStatus(env, r.market_id, "open");
          log.push(`result ${r.outcome} was challenged, posting again`);
          continue;
        }
        if (!st.finalized) await finalizeOnchain(env, c, r.market_id);
        try {
          await settleVaultOnchain(env, c, r.market_id);
        } catch (_) {
          /* already settled */
        }
        await setStatus(env, r.market_id, "final", { yes_fraction: st.yesFraction });
        log.push(`final ${r.outcome}`);
      } catch (e) {
        log.push(`finalize ${r.outcome} failed: ${e.shortMessage || e.message}`);
      }
    }
  }

  // 3. learn about new HIP-4 outcomes
  try {
    const outcomes = await listOutcomes(env);
    for (const o of outcomes) {
      if (o.cls === "stock") continue; // chosen by admitStocks
      if (o.closeTime < t + minLead || o.closeTime > t + maxLead) continue;
      const id = marketIdOf(o.outcome).toLowerCase();
      await env.DB.prepare(
        "INSERT OR IGNORE INTO markets (market_id, outcome, question, close_time, status, updated_at) VALUES (?, ?, ?, ?, 'new', ?)"
      )
        .bind(id, o.outcome, o.question, o.closeTime, t)
        .run();
    }
    log.push(`seen ${outcomes.length} HIP-4 outcomes`);
    await admitStocks(env, outcomes, t, log);
  } catch (e) {
    log.push(`outcomeMeta failed: ${e.message}`);
  }

  // 4. open some of them onchain
  const openCount = (
    await env.DB.prepare("SELECT COUNT(*) AS n FROM markets WHERE status = 'open' AND close_time > ?").bind(t).first()
  ).n;
  const room = Math.max(0, Math.min(maxOpenPerRun, maxOpen - openCount));
  if (room > 0) {
    const { results } = await env.DB.prepare(
      "SELECT * FROM markets WHERE status = 'new' AND close_time > ? ORDER BY close_time ASC LIMIT ?"
    )
      .bind(t + minLead, room)
      .all();
    for (const r of results) {
      try {
        const st = await marketState(env, c, r.market_id);
        if (st.exists) {
          await setStatus(env, r.market_id, "open");
          continue;
        }
        const tx = await openMarketOnchain(env, c, r.market_id, r.close_time, r.question);
        await setStatus(env, r.market_id, "open", { tx });
        log.push(`opened ${r.outcome}`);
      } catch (e) {
        log.push(`open ${r.outcome} failed: ${e.shortMessage || e.message}`);
      }
    }
  }

  await setMeta(env, "lastRun", { at: t, signer: signerAccount(env).address, log });
  return log;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return json({}, 204);
    try {
      if (url.pathname === "/api/config") return apiConfig(env);
      if (url.pathname === "/api/markets") return apiMarkets(env, url);
      if (url.pathname === "/api/quote") return apiQuote(env, url);
      if (url.pathname === "/api/health") return json((await getMeta(env, "lastRun")) || { at: null });
      if (url.pathname === "/api/stocks") return json({ rpcUrl: STOCK_CHAIN_RPC, chainId: 4663, stocks: stockList() });
      if (url.pathname === "/api/events") {
        const r = await apiEvents(env, url);
        return json(r, r.error ? 400 : 200);
      }
      if (url.pathname === "/api/key/message") {
        const address = url.searchParams.get("address") || "";
        if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return json({ error: "address required" }, 400);
        const issued = now();
        return json({ message: keyMessage(address, issued), issued });
      }
      if (url.pathname === "/api/key" && req.method === "POST") {
        const b = await req.json();
        try {
          const key = await issueKey(env, b);
          return json({ key, mcpUrl: `${url.origin}/mcp/${key}` });
        } catch (e) {
          return json({ error: e.message }, 400);
        }
      }
      if (url.pathname === "/api/key/revoke" && req.method === "POST") {
        const b = await req.json();
        return json({ revoked: await revokeKey(env, String(b.key || "")) });
      }
      if (url.pathname === "/mcp/public" || url.pathname === "/mcp/public/") {
        return handleMcp(req, env, { owner: null, origin: url.origin, client: "mcp" });
      }
      if (url.pathname.startsWith("/mcp/")) {
        const key = url.pathname.slice(5).replace(/\/$/, "");
        const owner = await ownerOfKey(env, key);
        if (!owner) return json({ error: "unknown or revoked key; get one at /terminal.html" }, 401);
        return handleMcp(req, env, { owner, origin: url.origin, client: "mcp" });
      }
      if (url.pathname === "/api/run" && req.method === "POST") {
        // manual keeper run, protected by a secret
        if (!env.ADMIN_TOKEN || req.headers.get("authorization") !== `Bearer ${env.ADMIN_TOKEN}`) {
          return json({ error: "unauthorized" }, 401);
        }
        const log = await runKeeper(env);
        const snaps = await snapshotMids(env);
        const agents = await runAgents(env);
        return json({ log, snapshots: snaps, agentsRan: agents });
      }
      if (url.pathname.startsWith("/api/")) return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: e.message }, 500);
    }
    return env.ASSETS.fetch(req);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        try {
          await runKeeper(env);
        } catch (e) {
          await setMeta(env, "lastRun", { at: now(), error: e.message });
        }
        try {
          const line = await indexEvents(env, clients(env).pub);
          await setMeta(env, "lastEvents", { at: now(), log: line });
        } catch (e) {
          // details only: the full message can include the RPC URL, which may hold an API key
          await setMeta(env, "lastEvents", { at: now(), error: e.shortMessage || e.message, details: String(e.details || e.cause?.details || "").slice(0, 300), step: e.step || null });
        }
        try {
          await snapshotMids(env);
          await runAgents(env);
        } catch (e) {
          await setMeta(env, "lastAgents", { at: now(), error: e.message });
        }
      })()
    );
  },
};
