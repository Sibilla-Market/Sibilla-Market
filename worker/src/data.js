// Shared reads: markets from D1, live HIP-4 books (cached), prices, the public chain client.
import { createPublicClient, http } from "viem";
import { yesBook } from "./hip4.js";
import { chainOf } from "./chain.js";

export const ONE = 1_000_000;
export const HALF_SPREAD = 10_000;
export const now = () => Math.floor(Date.now() / 1000);

export function publicClient(env) {
  return createPublicClient({ chain: chainOf(env), transport: http(env.RPC_URL) });
}

// Multicall3 at its standard address (deployed on Robinhood Chain mainnet and testnet).
export const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";

export async function cachedBook(env, outcome, ttl = 10) {
  const key = new Request(`https://cache.local/book/${outcome}`);
  const cache = caches.default;
  const hit = await cache.match(key);
  if (hit) return hit.json();
  const book = await yesBook(env, outcome);
  await cache.put(key, new Response(JSON.stringify(book), { headers: { "cache-control": `max-age=${ttl}` } }));
  return book;
}

/** Sibilla's own prices for a HIP-4 Yes mid (millionths). */
export function pricesOf(mid) {
  if (mid == null) return { yesBuy: null, noBuy: null, yesSell: null, noSell: null };
  return {
    yesBuy: mid + HALF_SPREAD,
    noBuy: ONE - mid + HALF_SPREAD,
    yesSell: mid - HALF_SPREAD,
    noSell: ONE - mid - HALF_SPREAD,
  };
}

export const cents = (m) => (m == null ? null : Math.round(m / 10_000) / 100); // 0.42 style
export const pct = (m) => (m == null ? null : Math.round(m / 10_000));

/** Why /api/quote would refuse this book right now (same bounds as index.js), or null if it can trade. */
export function notTradable(book) {
  if (book?.mid == null) return "No HIP-4 price right now.";
  if (book.spread != null && book.spread > 100_000)
    return `The HIP-4 order book is too thin right now (${Math.round(book.spread / 10_000)}¢ wide), so the chance shown is not reliable and trading is paused. Try again later.`;
  if (book.mid < 20_000 || book.mid > 980_000) return "Too one-sided: trading is open between 2% and 98% chance.";
  return null;
}

export function shapeMarket(r, book) {
  const p = pricesOf(book?.mid ?? null);
  // closed markets have no book: say nothing about trading them
  const why = book ? notTradable(book) : null;
  return {
    ...(book ? { tradableNow: !why } : {}),
    ...(why ? { notTradableBecause: why } : {}),
    marketId: r.market_id,
    hip4Outcome: r.outcome,
    question: r.question,
    closesAt: new Date(r.close_time * 1000).toISOString(),
    closesInHours: Math.round(((r.close_time - now()) / 3600) * 10) / 10,
    status: r.status,
    chanceYesPct: pct(book?.mid ?? null),
    yesPrice: cents(p.yesBuy),
    noPrice: cents(p.noBuy),
    result: r.yes_fraction == null ? null : r.yes_fraction / ONE,
  };
}

export async function openMarketRows(env, limit = 100) {
  const { results } = await env.DB.prepare(
    "SELECT m.*, i.kind, i.underlying, i.level FROM markets m LEFT JOIN market_info i ON i.market_id = m.market_id WHERE m.status = 'open' AND m.close_time > ? ORDER BY m.close_time ASC LIMIT ?"
  )
    .bind(now(), limit)
    .all();
  return results;
}

export async function withBooks(env, rows) {
  return Promise.all(
    rows.map(async (r) => {
      let book = null;
      if (r.status === "open" && r.close_time > now()) {
        try {
          book = await cachedBook(env, r.outcome);
        } catch (_) {}
      }
      return { row: r, book };
    })
  );
}

/** Find one market by id, HIP-4 outcome number, or words in its question. */
export async function findMarkets(env, query, limit = 5) {
  const q = String(query ?? "").trim();
  if (/^0x[0-9a-fA-F]{64}$/.test(q)) {
    const r = await env.DB.prepare("SELECT * FROM markets WHERE market_id = ?").bind(q.toLowerCase()).first();
    return r ? [r] : [];
  }
  if (/^#?\d+$/.test(q)) {
    const r = await env.DB.prepare("SELECT * FROM markets WHERE outcome = ? AND status != 'new'")
      .bind(Number(q.replace("#", "")))
      .first();
    return r ? [r] : [];
  }
  const words = tokens(q);
  if (!words.length) return [];
  const { results } = await env.DB.prepare(
    "SELECT * FROM markets WHERE status != 'new' AND close_time > ? ORDER BY close_time ASC LIMIT 300"
  )
    .bind(now() - 14 * 86400)
    .all();
  // Markets still open come first (soonest closing first); closed ones after, newest first.
  const t = now();
  const live = (r) => (r.status === "open" && r.close_time > t ? 1 : 0);
  return results
    .map((r) => ({ r, s: score(words, r.question) }))
    .filter((x) => x.s > 0)
    .sort(
      (a, b) =>
        live(b.r) - live(a.r) ||
        b.s - a.s ||
        (live(a.r) ? a.r.close_time - b.r.close_time : b.r.close_time - a.r.close_time)
    )
    .slice(0, limit)
    .map((x) => x.r);
}

const ALIASES = { btc: "bitcoin", eth: "ethereum", sol: "solana", xbt: "bitcoin", hype: "hyperliquid",
  // company and ETF names -> the ticker used in the question
  nvidia: "nvda", tesla: "tsla", apple: "aapl", microsoft: "msft", amazon: "amzn", google: "googl", alphabet: "googl", micron: "mu",
  sandisk: "sndk", roblox: "rblx", spacex: "spcx", anthropic: "ant", coinbase: "coin", palantir: "pltr",
  spy: "sp500", qqq: "xyz100", nasdaq: "xyz100" };
const STOP = new Set(["will", "be", "the", "a", "an", "at", "on", "of", "in", "by", "to", "above", "below", "price", "utc", "is", "for", "and", "or", "than", "end"]);

export function tokens(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[$,?]/g, " ")
    .split(/[^a-z0-9.]+/)
    .filter((w) => w && !STOP.has(w))
    .map((w) => ALIASES[w] || w);
}

export function score(words, text) {
  const t = new Set(tokens(text));
  let s = 0;
  for (const w of words) {
    if (t.has(w)) s += /^\d/.test(w) ? 2 : 1;
    else if (/^\d+(\.\d+)?k$/.test(w) && t.has(String(parseFloat(w) * 1000))) s += 2;
  }
  return s;
}
