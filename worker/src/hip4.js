// Reading Hyperliquid HIP-4 outcome markets.
// Docs used: POST {base}/info with {"type":"outcomeMeta"}, {"type":"l2Book","coin":"#<10*outcome+side>"}
// and {"type":"settledOutcome", ...}. Side 0 = Yes, 1 = No.

import { stockOf } from "./stocks.js";

export const ONE = 1_000_000;

export async function hl(env, body) {
  const base = env.HL_API || "https://api.hyperliquid.xyz";
  const r = await fetch(base + "/info", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`Hyperliquid ${body.type} answered ${r.status}`);
  return r.json();
}

/** "class:priceBinary|underlying:BTC|expiry:20261113-0600" -> { class: "priceBinary", ... } */
export function parseDescription(desc) {
  const out = {};
  for (const part of String(desc || "").split("|")) {
    const i = part.indexOf(":");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/** "20261113-0600" (UTC) -> unix seconds, or null */
export function parseExpiry(s) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(String(s || ""));
  if (!m) return null;
  return Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Never round: the question must show the exact level the market settles on.
function fmtUsd(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return "$" + n.toLocaleString("en-US", { maximumFractionDigits: 6 });
}

function fmtWhen(close) {
  const t = new Date(close * 1000);
  const hh = String(t.getUTCHours()).padStart(2, "0");
  const mm = String(t.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm} UTC on ${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]}`;
}

/**
 * A stock or index price market, or null for anything else. HIP-4 template "binaryPrice" resolves
 * to Yes if the average perp price over the last {seconds} seconds before {time} is ABOVE
 * {threshold} (equal is No). Only perp price sources are accepted, not custom VWAP descriptions.
 */
export function parseStock(outcome) {
  if (outcome.name !== "template:binaryPrice") return null;
  const d = parseDescription(outcome.description);
  const symbol = stockOf(d.perp);
  const closeTime = parseExpiry(d.time);
  if (!symbol || !closeTime || !(Number(d.threshold) > 0)) return null;
  const src = d.priceDescription || "";
  if (src !== `the Hyperliquid ${d.perp} perp trade` && src !== `${d.perp}-USDC perp mark`) return null;
  return {
    outcome: Number(outcome.outcome),
    closeTime,
    question: `Will ${symbol} (Hyperliquid perp) be above ${fmtUsd(d.threshold)} at ${fmtWhen(closeTime)}?`,
    cls: "stock",
    underlying: symbol,
    level: d.threshold,
  };
}

/** Turn a HIP-4 outcome into a plain-English Yes/No question. */
export function questionOf(outcome, questions = []) {
  const d = parseDescription(outcome.description);
  const close = parseExpiry(d.expiry);
  const when = close ? fmtWhen(close) : null;

  if (d.class === "priceBinary" && d.underlying && d.targetPrice) {
    return `Will ${d.underlying} be above ${fmtUsd(d.targetPrice)} at ${when ?? "expiry"}?`;
  }
  const q = questions.find((x) => (x.namedOutcomes || []).includes(outcome.outcome));
  const label = String(outcome.name || "").replace(/^template:/, "");
  if (q) {
    const qd = parseDescription(q.description);
    const title = qd.title || qd.question || q.name || "Question";
    return `${title}: ${label || "this outcome"}${when ? ` (by ${when})` : ""}?`;
  }
  if (d.title || d.question) return `${d.title || d.question}${when ? ` (by ${when})` : ""}?`;
  // Fallback: show the raw fields so nothing is hidden.
  const parts = Object.entries(d)
    .filter(([k]) => k !== "expiry")
    .map(([k, v]) => `${k} ${v}`)
    .join(", ");
  return `${label || "Outcome"} ${outcome.outcome}: ${parts}${when ? ` (by ${when})` : ""}?`;
}

/** All HIP-4 outcomes with a close time and a question. */
export async function listOutcomes(env) {
  const meta = await hl(env, { type: "outcomeMeta" });
  const questions = meta.questions || [];
  const out = [];
  for (const o of meta.outcomes || []) {
    const stock = parseStock(o);
    if (stock) {
      out.push(stock);
      continue;
    }
    const d = parseDescription(o.description);
    const closeTime = parseExpiry(d.expiry);
    if (!closeTime) continue;
    out.push({
      outcome: Number(o.outcome),
      closeTime,
      question: questionOf(o, questions),
      cls: d.class || null,
      underlying: d.underlying || null,
    });
  }
  return out;
}

/** Best bid/ask of the Yes book, as millionths of a dollar. */
export async function yesBook(env, outcome) {
  const book = await hl(env, { type: "l2Book", coin: `#${10 * Number(outcome)}` });
  const levels = book?.levels || [[], []];
  const bid = levels[0]?.[0] ? Math.round(Number(levels[0][0].px) * ONE) : null;
  const ask = levels[1]?.[0] ? Math.round(Number(levels[1][0].px) * ONE) : null;
  if (bid == null || ask == null || !(ask > bid)) return { bid, ask, mid: null, spread: null };
  return { bid, ask, mid: Math.round((bid + ask) / 2), spread: ask - bid };
}

/**
 * How much a Yes share is worth once HIP-4 has settled, as millionths (0..1_000_000), or null.
 * NOTE: the request shape of settledOutcome is not fully documented; verify on testnet.
 */
export async function settledFraction(env, outcome) {
  let res;
  try {
    res = await hl(env, { type: "settledOutcome", outcome: Number(outcome) });
  } catch (e) {
    return null;
  }
  if (!res) return null;
  const raw = res.settleFraction ?? res.settle_fraction ?? res?.details?.settleFraction;
  if (raw == null) return null;
  const f = Number(raw);
  if (!Number.isFinite(f) || f < 0 || f > 1) return null;
  return Math.round(f * ONE);
}
