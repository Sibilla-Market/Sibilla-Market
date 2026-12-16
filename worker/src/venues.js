// Other venues the terminal compares against. Read-only, public endpoints, best effort.
import { tokens, score } from "./data.js";

const POLY = "https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=500&order=volume24hr&ascending=false";

function parseArr(v) {
  if (Array.isArray(v)) return v;
  try {
    return JSON.parse(v);
  } catch (_) {
    return [];
  }
}

/** Active Polymarket markets (cached 2 minutes). Returns [] if the API is unreachable. */
export async function polymarket(env) {
  const key = new Request("https://cache.local/polymarket");
  const cache = caches.default;
  const hit = await cache.match(key);
  if (hit) return hit.json();
  let out = [];
  try {
    const r = await fetch(env.POLYMARKET_API || POLY, { headers: { accept: "application/json" } });
    if (r.ok) {
      const arr = await r.json();
      out = (Array.isArray(arr) ? arr : arr.markets || [])
        .map((m) => {
          const names = parseArr(m.outcomes).map((x) => String(x).toLowerCase());
          const prices = parseArr(m.outcomePrices).map(Number);
          const yi = names.indexOf("yes");
          if (yi < 0 || !Number.isFinite(prices[yi])) return null;
          return {
            venue: "Polymarket",
            question: m.question,
            yesPrice: Math.round(prices[yi] * 100) / 100,
            endsAt: m.endDate || null,
            volume24h: Math.round(Number(m.volume24hr || 0)),
            url: m.slug ? `https://polymarket.com/market/${m.slug}` : null,
          };
        })
        .filter(Boolean);
    }
  } catch (_) {}
  await cache.put(key, new Response(JSON.stringify(out), { headers: { "cache-control": "max-age=120" } }));
  return out;
}

export function bestMatches(list, query, limit = 5) {
  const words = tokens(query);
  return list
    .map((m) => ({ m, s: score(words, m.question) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, limit)
    .map((x) => x.m);
}
