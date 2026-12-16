// Scheduled work for the terminal: hourly price snapshots and the people's agents.
import { now, cachedBook, openMarketRows, pct, tokens, score, shapeMarket, withBooks } from "./data.js";

const HOUR = 3600;

export async function snapshotMids(env) {
  const t = Math.floor(now() / HOUR) * HOUR;
  const last = await env.DB.prepare("SELECT v FROM meta WHERE k = 'lastSnapshot'").first();
  if (last && Number(JSON.parse(last.v)) >= t) return 0;
  const rows = await openMarketRows(env, 100);
  let n = 0;
  for (const r of rows) {
    try {
      const b = await cachedBook(env, r.outcome);
      if (b.mid == null) continue;
      await env.DB.prepare("INSERT OR REPLACE INTO snapshots (market_id, t, mid) VALUES (?, ?, ?)").bind(r.market_id, t, b.mid).run();
      n++;
    } catch (_) {}
  }
  await env.DB.prepare("INSERT INTO meta (k, v) VALUES ('lastSnapshot', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(t)).run();
  // keep 30 days of history
  await env.DB.prepare("DELETE FROM snapshots WHERE t < ?").bind(t - 30 * 86400).run();
  return n;
}

async function note(env, agent, text) {
  await env.DB.prepare("INSERT INTO agent_notes (agent_id, owner, text, by, created_at) VALUES (?, ?, ?, 'agent', ?)")
    .bind(agent.id, agent.owner, text, now())
    .run();
}

async function runAlert(env, g, params) {
  const rows = params.marketId
    ? (await env.DB.prepare("SELECT * FROM markets WHERE market_id = ?").bind(params.marketId).all()).results
    : await openMarketRows(env, 100);
  const last = params.lastMids || {};
  const next = {};
  const hits = [];
  for (const r of rows) {
    if (r.status !== "open" || r.close_time <= now()) continue;
    let mid = null;
    try {
      mid = (await cachedBook(env, r.outcome)).mid;
    } catch (_) {}
    if (mid == null) continue;
    next[r.market_id] = mid;
    const before = last[r.market_id];
    if (before != null) {
      const d = pct(mid) - pct(before);
      if (Math.abs(d) >= params.threshold) hits.push(`${r.question} moved ${d > 0 ? "+" : ""}${d} pts (${pct(before)}% → ${pct(mid)}% chance of Yes)`);
    }
  }
  params.lastMids = next;
  if (hits.length) await note(env, g, `Alert: ${hits.join("; ")}`);
  return params;
}

async function runWatch(env, g, params) {
  const since = g.last_run || g.created_at;
  const { results } = await env.DB.prepare("SELECT * FROM markets WHERE status = 'open' AND updated_at >= ? AND close_time > ?")
    .bind(since, now())
    .all();
  const w = tokens(params.words);
  const hits = results.filter((r) => score(w, r.question) > 0);
  if (hits.length) await note(env, g, `New markets matching "${params.words}": ${hits.map((r) => r.question).join("; ")}`);
  return params;
}

async function runBrief(env, g, params) {
  const rows = await openMarketRows(env, 100);
  const withB = await withBooks(env, rows);
  const since = now() - 24 * HOUR;
  const moves = [];
  for (const { row, book } of withB) {
    if (book?.mid == null) continue;
    const then = await env.DB.prepare("SELECT mid FROM snapshots WHERE market_id = ? AND t <= ? ORDER BY t DESC LIMIT 1")
      .bind(row.market_id, since)
      .first();
    if (then) moves.push({ q: row.question, d: pct(book.mid) - pct(then.mid), to: pct(book.mid) });
  }
  moves.sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
  const closing = withB.filter(({ row }) => row.close_time <= now() + 24 * HOUR).map(({ row, book }) => shapeMarket(row, book));
  const parts = [];
  if (moves.length) parts.push("Biggest moves in 24h: " + moves.slice(0, 5).map((m) => `${m.q} ${m.d > 0 ? "+" : ""}${m.d} pts (now ${m.to}%)`).join("; "));
  if (closing.length) parts.push("Closing in 24h: " + closing.slice(0, 5).map((m) => `${m.question} (${m.chanceYesPct ?? "?"}%)`).join("; "));
  parts.push(`${rows.length} markets open.`);
  await note(env, g, "Daily brief. " + parts.join(" "));
  return params;
}

export async function runAgents(env) {
  const t = now();
  const { results } = await env.DB.prepare(
    "SELECT * FROM agents WHERE status = 'active' AND ((schedule = 'hourly' AND last_run <= ?) OR (schedule = 'daily' AND last_run <= ?)) LIMIT 50"
  )
    .bind(t - HOUR + 60, t - 24 * HOUR + 60)
    .all();
  let ran = 0;
  for (const g of results) {
    let params = JSON.parse(g.params || "{}");
    try {
      if (g.kind === "alert") params = await runAlert(env, g, params);
      else if (g.kind === "watch") params = await runWatch(env, g, params);
      else if (g.kind === "brief") params = await runBrief(env, g, params);
      ran++;
    } catch (e) {
      await note(env, g, `Run failed: ${e.message}`);
    }
    await env.DB.prepare("UPDATE agents SET last_run = ?, params = ? WHERE id = ?").bind(t, JSON.stringify(params), g.id).run();
  }
  return ran;
}
