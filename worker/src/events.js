// Copies the vault log and parlay openings from the chain into D1.
// The website reads them from /api/events instead of scanning the chain itself:
// public RPCs cap eth_getLogs at 100,000 blocks (mainnet makes about 300,000 a day), Alchemy's free
// tier at 10 blocks, and the public RPC rate-limits Cloudflare's shared addresses. So the keeper asks
// the block explorer (Blockscout, Etherscan-style logs API, no block-range cap) first, and only
// falls back to RPC slices when the explorer does not answer.
import { createPublicClient, http, decodeEventLog, toEventSelector } from "viem";
import { EXCHANGE_ABI } from "./abi.js";

const NAMES = ["VaultDeposit", "VaultWithdraw", "TeamFeesClaimed", "ParlayOpened"];
const EVENTS = EXCHANGE_ABI.filter((x) => x.type === "event" && NAMES.includes(x.name));
const STEP = 50_000n; // blocks per eth_getLogs call, under every RPC's cap
const MAX_CALLS = 8; // per keeper run, to stay well inside the Worker's subrequest budget

async function getCursor(env) {
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'eventsBlock'").first();
  if (row) return BigInt(JSON.parse(row.v));
  return BigInt(env.DEPLOY_BLOCK || 0) - 1n;
}

async function setCursor(env, b) {
  await env.DB.prepare("INSERT INTO meta (k, v) VALUES ('eventsBlock', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
    .bind(JSON.stringify(b.toString()))
    .run();
}

/**
 * Indexes new events since the last run. Returns a short log line.
 * Order: the Worker's own RPC (RPC_URL, e.g. a paid Alchemy plan), the chain's public RPC, then the
 * block explorer. Free Alchemy caps a log query at 10 blocks, the public RPC rate-limits Cloudflare's
 * shared addresses and the mainnet explorer challenges bots, so the later ones are only fallbacks.
 * A failed run leaves the cursor where it was, so the next run (5 minutes later) picks up the gap.
 */
export async function indexEvents(env, pub) {
  const sources = [["Worker RPC", (c) => indexWith(env, c), pub]];
  if (env.PUBLIC_RPC_URL && env.PUBLIC_RPC_URL !== env.RPC_URL) {
    sources.push(["public RPC", (c) => indexWith(env, c), createPublicClient({ transport: http(env.PUBLIC_RPC_URL, { retryCount: 1, retryDelay: 1500 }) })]);
  }
  if (env.EXPLORER_URL) sources.push(["explorer", (c) => indexFromExplorer(env, c), pub]);
  const errors = [];
  for (const [label, run, client] of sources) {
    try {
      return `(${label}) ` + (await run(client));
    } catch (e) {
      errors.push(`${label}: ${e.step || "?"} ${String(e.details || e.shortMessage || e.message).slice(0, 80)}`);
    }
  }
  const err = new Error("could not read events this run; will retry");
  err.step = errors.join(" | ");
  throw err;
}

function rowFor(env, l, ts) {
  const a = l.args || {};
  const account = a.from || a.to || a.owner || null;
  const amount = a.amount ?? a.stake ?? null;
  return env.DB.prepare(
    "INSERT OR IGNORE INTO chain_events (tx, log_index, block, ts, name, account, amount, parlay_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(
    l.transactionHash,
    Number(l.logIndex),
    Number(l.blockNumber),
    ts ?? null,
    l.eventName,
    account ? String(account).toLowerCase() : null,
    amount == null ? null : amount.toString(),
    a.id == null ? null : a.id.toString()
  );
}

// One request per event type, from the cursor to the chain head; the explorer returns up to 1,000 logs.
async function indexFromExplorer(env, pub) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(env.EXCHANGE_ADDRESS || "") || /^0x0{40}$/.test(env.EXCHANGE_ADDRESS)) return null;
  const cursor = await getCursor(env);
  const head = await pub.getBlockNumber();
  if (head <= cursor) return null;
  let upTo = head;
  const rows = [];
  for (const ev of EVENTS) {
    const q = new URLSearchParams({
      module: "logs",
      action: "getLogs",
      address: env.EXCHANGE_ADDRESS,
      fromBlock: String(cursor + 1n),
      toBlock: String(head),
      topic0: toEventSelector(ev),
    });
    const r = await fetch(`${env.EXPLORER_URL.replace(/\/$/, "")}/api?${q}`, { headers: { accept: "application/json" } });
    const j = await r.json().catch(() => null);
    if (!j) throw new Error(`explorer answered ${r.status}, not JSON`);
    const list = Array.isArray(j.result) ? j.result : [];
    if (j.status !== "1" && !/no (records|logs) found/i.test(String(j.message))) throw new Error(`explorer: ${j.message} ${typeof j.result === "string" ? j.result : ""}`);
    for (const x of list) {
      const d = decodeEventLog({ abi: [ev], data: x.data, topics: x.topics.filter(Boolean) });
      rows.push(rowFor(env, { ...d, transactionHash: x.transactionHash, logIndex: BigInt(x.logIndex), blockNumber: BigInt(x.blockNumber) }, Number(BigInt(x.timeStamp))));
    }
    // a full page may be cut short: only trust blocks below its last one
    if (list.length >= 1000) {
      const last = BigInt(list[list.length - 1].blockNumber) - 1n;
      if (last < upTo) upTo = last;
    }
  }
  if (rows.length) await env.DB.batch(rows);
  await setCursor(env, upTo);
  return `events indexed to block ${upTo} via explorer${rows.length ? `, ${rows.length} new` : ""}`;
}

async function step(name, fn) {
  try {
    return await fn();
  } catch (e) {
    e.step = name;
    throw e;
  }
}

async function indexWith(env, pub) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(env.EXCHANGE_ADDRESS || "") || /^0x0{40}$/.test(env.EXCHANGE_ADDRESS)) return null;
  let cursor = await getCursor(env);
  const latest = await step("getBlockNumber", () => pub.getBlockNumber());
  if (latest <= cursor) return null;
  let calls = 0,
    found = 0;
  const times = new Map();
  while (cursor < latest && calls < MAX_CALLS) {
    const from = cursor + 1n;
    const to = from + STEP - 1n < latest ? from + STEP - 1n : latest;
    const logs = await step(`getLogs ${from}-${to}`, () => pub.getLogs({ address: env.EXCHANGE_ADDRESS, events: EVENTS, fromBlock: from, toBlock: to }));
    calls++;
    const rows = [];
    for (const l of logs) {
      if (!l.eventName || l.removed) continue;
      if (!times.has(l.blockNumber) && times.size < 20) {
        calls++;
        times.set(l.blockNumber, Number((await pub.getBlock({ blockNumber: l.blockNumber })).timestamp));
      }
      const a = l.args || {};
      const account = a.from || a.to || a.owner || null;
      const amount = a.amount ?? a.stake ?? null;
      rows.push(
        env.DB.prepare(
          "INSERT OR IGNORE INTO chain_events (tx, log_index, block, ts, name, account, amount, parlay_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        ).bind(
          l.transactionHash,
          Number(l.logIndex),
          Number(l.blockNumber),
          times.get(l.blockNumber) ?? null,
          l.eventName,
          account ? String(account).toLowerCase() : null,
          amount == null ? null : amount.toString(),
          a.id == null ? null : a.id.toString()
        )
      );
    }
    if (rows.length) await env.DB.batch(rows);
    found += rows.length;
    cursor = to;
    await setCursor(env, cursor);
  }
  return `events indexed to block ${cursor}${found ? `, ${found} new` : ""}${cursor < latest ? ` (${latest - cursor} blocks to go)` : ""}`;
}

/** GET /api/events?names=VaultDeposit,VaultWithdraw&account=0x... */
export async function apiEvents(env, url) {
  const names = (url.searchParams.get("names") || NAMES.join(","))
    .split(",")
    .map((s) => s.trim())
    .filter((s) => NAMES.includes(s));
  if (!names.length) return { error: "unknown event names" };
  const account = (url.searchParams.get("account") || "").toLowerCase();
  if (account && !/^0x[0-9a-f]{40}$/.test(account)) return { error: "bad account" };
  const where = [`name IN (${names.map(() => "?").join(",")})`];
  const binds = [...names];
  if (account) {
    where.push("account = ?");
    binds.push(account);
  }
  const { results } = await env.DB.prepare(
    `SELECT tx, log_index, block, ts, name, account, amount, parlay_id FROM chain_events WHERE ${where.join(" AND ")} ORDER BY block DESC, log_index DESC LIMIT 500`
  )
    .bind(...binds)
    .all();
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'eventsBlock'").first();
  return { indexedTo: row ? JSON.parse(row.v) : null, events: results };
}
