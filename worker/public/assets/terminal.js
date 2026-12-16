// Sibilla terminal in the browser: slash commands that call the same MCP tools Claude uses.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const KEY_STORE = "sibilla.key";
let key = null;
try {
  key = localStorage.getItem(KEY_STORE);
} catch (_) {}

function toast(msg, err = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast show" + (err ? " err" : "");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.className = "toast"), 4000);
}

const mcpUrl = () => `${location.origin}/mcp/${key || "public"}`;
let rpcId = 0;
async function call(name, args = {}) {
  const r = await fetch(mcpUrl(), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || "Please try again in a moment");
  if (r.status === 401) throw new Error("Your key has expired. Get a fresh one.");
  const res = j.result;
  if (res.isError) throw new Error(res.content?.[0]?.text || "error");
  return res.structuredContent ?? JSON.parse(res.content?.[0]?.text || "{}");
}

// ---------------------------------------------------------------- rendering
const c = (v) => (v == null ? "—" : `${Math.round(v * 100)}¢`);
const when = (iso) => (iso ? new Date(iso).toUTCString().slice(5, 22) + " UTC" : "—");
const table = (head, rows) =>
  `<table class="t">${head.some((h) => h.t) ? `<thead><tr>${head.map((h) => `<th class="${h.n ? "num" : ""}">${esc(h.t)}</th>`).join("")}</tr></thead>` : ""}<tbody>${rows
    .map((r) => `<tr>${r.map((cell, i) => `<td class="${head[i].n ? "num" : head[i].q ? "qcell" : ""}">${cell}</td>`).join("")}</tr>`)
    .join("")}</tbody></table>`;

const R = {
  list_markets: (d) =>
    d.markets.length
      ? table(
          [{ t: "Question", q: 1 }, { t: "Chance", n: 1 }, { t: "Yes", n: 1 }, { t: "No", n: 1 }, { t: "Closes", n: 1 }],
          d.markets.map((m) => [
            esc(m.question) + (m.notTradableBecause ? ` <span title="${esc(m.notTradableBecause)}">⚠ not tradable now</span>` : ""),
            m.chanceYesPct == null ? "—" : `${m.chanceYesPct}%`,
            c(m.yesPrice),
            c(m.noPrice),
            `${m.closesInHours}h`,
          ])
        )
      : `<p>Try another word, such as BTC or ETH.</p>`,
  closing_soon: (d) => R.list_markets(d),
  get_market: (d) =>
    `<p class="title">${esc(d.question)}</p>${table(
      [{ t: "" }, { t: "Value", n: 1 }],
      [
        ["Chance of Yes", d.chanceYesPct == null ? "—" : `${d.chanceYesPct}%`],
        ["HIP-4 bid / ask", `${c(d.hip4?.bid)} / ${c(d.hip4?.ask)}`],
        ["Buy Yes / Buy No here", `${c(d.sibilla?.buyYes)} / ${c(d.sibilla?.buyNo)}`],
        ["Sell Yes / Sell No here", `${c(d.sibilla?.sellYes)} / ${c(d.sibilla?.sellNo)}`],
        ["Closes", when(d.closesAt)],
        ["Vault can take (shares)", d.vault ? d.vault.maxNetPositionShares.toFixed(2) : "—"],
        ...(d.notTradableBecause ? [["⚠ Not tradable now", esc(d.notTradableBecause)]] : []),
      ]
    )}`,
  compare_odds: (d) =>
    (d.results.length
      ? table(
          [{ t: "Venue" }, { t: "Question", q: 1 }, { t: "Yes", n: 1 }],
          d.results.map((x) => [
            esc(x.venue),
            x.url ? `<a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.question)}</a>` : esc(x.question),
            c(x.yesPrice ?? x.yesMid),
          ])
        )
      : `<p>Nothing matched on any venue.</p>`) + `<p class="small" style="margin-top:8px">${esc(d.note)}</p>`,
  hedge: (d) =>
    `<p class="small" style="margin:0 0 8px">${esc(d.howItWorks)}</p>` +
    (d.candidates.length
      ? table(
          [{ t: "Market", q: 1 }, { t: "Buy", n: 0 }, { t: "Price", n: 1 }, { t: "Cost", n: 1 }],
          d.candidates.map((x) => [esc(x.question), x.buySide, c(x.pricePerShare), x.costToProtect == null ? "—" : x.costToProtect.toFixed(2)])
        )
      : `<p>${esc(d.none)}</p>`),
  brief: (d) => {
    let h = "";
    h += d.biggestMoves.length
      ? `<p class="title">Biggest moves, last ${d.lookbackHours}h</p>` +
        table(
          [{ t: "Question", q: 1 }, { t: "From", n: 1 }, { t: "Now", n: 1 }, { t: "Change", n: 1 }],
          d.biggestMoves.map((m) => [esc(m.question), `${m.from}%`, `${m.to}%`, `<span class="${m.changePts >= 0 ? "up" : "down"}">${m.changePts > 0 ? "+" : ""}${m.changePts}</span>`])
        )
      : `<p class="small">${esc(d.note || "No moves recorded yet.")}</p>`;
    if (d.closingWithin24h.length) h += `<p class="title" style="margin-top:14px">Closing within 24h</p>` + R.list_markets({ markets: d.closingWithin24h });
    if (d.newlyOpened.length) h += `<p class="title" style="margin-top:14px">Newly opened</p><ul>${d.newlyOpened.map((q) => `<li>${esc(q)}</li>`).join("")}</ul>`;
    return h;
  },
  hip4_outcomes: (d) =>
    table([{ t: "HIP-4", n: 0 }, { t: "Question", q: 1 }, { t: "Yes mid", n: 1 }], d.outcomes.map((o) => [`#${o.hip4Outcome}`, esc(o.question), c(o.yesMid)])),
  my_positions: (d) =>
    d.positions.length
      ? table(
          [{ t: "Market", q: 1 }, { t: "Yes", n: 1 }, { t: "No", n: 1 }, { t: "Worth", n: 1 }, { t: "State" }],
          d.positions.map((p) => [esc(p.question), p.yesShares.toFixed(2), p.noShares.toFixed(2), p.worthNowUsdg == null ? "—" : p.worthNowUsdg.toFixed(2), esc(p.state)])
        ) + (d.redeemable ? `<p style="margin-top:10px"><a class="btn btn-mal" href="/app.html">Redeem ${d.redeemable} in the app</a></p>` : "")
      : `<p>Shares for ${esc(d.wallet)} will show here after a trade.</p>`,
  draft_trade: (d) =>
    `<p class="title">${esc(d.action)} · ${esc(d.question)}</p>` +
    table(
      [{ t: "" }, { t: "", n: 1 }],
      [
        ["Price per share", c(d.pricePerShare)],
        ["Shares", d.shares],
        ["Fee (2%)", d.fee2pct],
        d.totalUsdg != null ? ["Total", d.totalUsdg] : ["You receive", d.receiveUsdg],
        ...(d.paysIfRight != null ? [["Pays if right", d.paysIfRight]] : []),
      ]
    ) +
    (d.yourSavedRules ? `<p class="small" style="margin-top:8px">Your rules: ${d.yourSavedRules.map(esc).join(" · ")}</p>` : "") +
    `<p style="margin-top:12px"><a class="btn btn-mal" href="${esc(d.openToSign)}">Open in the app to sign</a></p>`,
  memory_search: (d) =>
    d.items.length ? table([{ t: "#" }, { t: "Rule or fact", q: 1 }, { t: "Tags" }], d.items.map((m) => [m.id, esc(m.text), esc(m.tags)])) : `<p>No saved rules yet. Try <code>/remember never more than 5 USDG per market</code>.</p>`,
  memory_add: (d) => `<p>Saved #${d.id}: ${esc(d.text)}</p>`,
  memory_delete: (d) => `<p>${d.deleted ? "Deleted." : "Nothing with that id."}</p>`,
  vault_save: (d) => `<p>Saved <b>${esc(d.saved)}</b>, version ${d.version}.</p>`,
  vault_read: (d) =>
    d.documents
      ? d.documents.length
        ? table([{ t: "Document" }, { t: "Versions", n: 1 }, { t: "Updated", n: 1 }], d.documents.map((x) => [esc(x.name), x.versions, when(x.updated)]))
        : `<p>Your vault is empty. Try <code>/save journal | first note</code>.</p>`
      : `<p class="title">${esc(d.name)} · v${d.version}</p><pre>${esc(d.body)}</pre>`,
  vault_versions: (d) => table([{ t: "Version" }, { t: "From" }, { t: "Chars", n: 1 }, { t: "Saved", n: 1 }], d.versions.map((v) => [v.version, esc(v.from), v.chars, when(v.saved)])),
  agent_create: (d) => `<p>Agent #${d.agentId} created (${esc(d.kind)}, ${esc(d.schedule)}). ${esc(d.note)}</p>`,
  agent_list: (d) =>
    d.agents.length
      ? table([{ t: "#" }, { t: "Goal", q: 1 }, { t: "Kind" }, { t: "Schedule" }, { t: "Status" }], d.agents.map((g) => [g.id, esc(g.goal), g.kind, g.schedule, g.status]))
      : `<p>Start an agent: try <code>/alert 10</code>, <code>/watch ETH</code> or <code>/daily</code>.</p>`,
  agent_notes: (d) => (d.notes.length ? `<ul>${d.notes.map((n) => `<li><b>${esc(n.by)}</b> · ${when(n.at)} — ${esc(n.text)}</li>`).join("")}</ul>` : `<p>Your notes will show here.</p>`),
  agent_note: () => `<p>Note saved.</p>`,
  agent_pause: (d) => `<p>${d.updated ? `Agent is now ${esc(d.status)}.` : "Pick an agent from your list."}</p>`,
};

const HELP = [
  ["/markets [words]", "open markets, optionally filtered"],
  ["/market <words|#outcome>", "one market in detail"],
  ["/odds <question>", "compare Yes across Sibilla, HIP-4, Polymarket"],
  ["/hip4 [words]", "live HIP-4 outcomes on Hyperliquid"],
  ["/hedge <asset> [short] [usdg]", "markets that protect a position"],
  ["/brief [hours]", "what moved"],
  ["/closing [hours]", "markets closing soon"],
  ["/positions [wallet]", "your shares and what to redeem"],
  ["/buy <yes|no> <usdg> <market words>", "draft a buy to sign in the app"],
  ["/sell <yes|no> <shares> <market words>", "draft a sell"],
  ["/remember <text> [#tag]", "save a rule"],
  ["/rules [words]", "read your rules"],
  ["/forget <id>", "delete a rule"],
  ["/save <name> | <text>", "save a document to your vault"],
  ["/read [name]", "read a document, or list them"],
  ["/versions <name>", "every version of a document"],
  ["/alert <points> [market words]", "agent: note moves of that many points"],
  ["/watch <words>", "agent: note new markets with these words"],
  ["/daily", "agent: a daily brief"],
  ["/agents · /notes <id> · /note <id> <text> · /pause <id> · /resume <id>", "manage agents"],
];

// ---------------------------------------------------------------- commands
function parse(line) {
  const t = line.trim();
  if (!t) return null;
  if (!t.startsWith("/")) return ["compare_odds", { question: t }];
  const [cmd, ...rest] = t.split(/\s+/);
  const arg = rest.join(" ");
  const tags = (arg.match(/#[\w-]+/g) || []).map((x) => x.slice(1)).join(",");
  const noTags = arg.replace(/#[\w-]+/g, "").trim();
  switch (cmd.toLowerCase()) {
    case "/help": return ["help"];
    case "/markets": return ["list_markets", arg ? { search: arg } : {}];
    case "/market": return ["get_market", { market: arg }];
    case "/odds": return ["compare_odds", { question: arg }];
    case "/hip4": return ["hip4_outcomes", arg ? { search: arg } : {}];
    case "/hedge": {
      const short = /\bshort\b/i.test(arg);
      const num = arg.match(/\b(\d+(\.\d+)?)\b/);
      const asset = rest.find((w) => /^[a-z]{2,6}$/i.test(w) && !/^short|long$/i.test(w)) || "BTC";
      return ["hedge", { asset, direction: short ? "short" : "long", ...(num ? { protect_usdg: Number(num[1]) } : {}) }];
    }
    case "/brief": return ["brief", arg ? { hours: Number(arg) } : {}];
    case "/closing": return ["closing_soon", arg ? { hours: Number(arg) } : {}];
    case "/positions": return ["my_positions", arg ? { wallet: arg } : {}];
    case "/buy":
    case "/sell": {
      const [side, amount, ...m] = rest;
      return ["draft_trade", { side: String(side).toLowerCase(), amount: Number(amount), market: m.join(" "), action: cmd === "/sell" ? "sell" : "buy" }];
    }
    case "/remember": return ["memory_add", { text: noTags, ...(tags ? { tags } : {}) }];
    case "/rules": return ["memory_search", arg ? { query: arg } : {}];
    case "/forget": return ["memory_delete", { id: Number(arg) }];
    case "/save": {
      const [name, ...body] = arg.split("|");
      return ["vault_save", { name: name.trim(), body: body.join("|").trim() }];
    }
    case "/read": return ["vault_read", arg ? { name: arg } : {}];
    case "/versions": return ["vault_versions", { name: arg }];
    case "/alert": {
      const pts = Number(rest[0]) || 10;
      const m = rest.slice(Number(rest[0]) ? 1 : 0).join(" ");
      return ["agent_create", { kind: "alert", goal: `Alert me on moves of ${pts} points${m ? " in " + m : ""}`, threshold_points: pts, ...(m ? { market: m } : {}) }];
    }
    case "/watch": return ["agent_create", { kind: "watch", goal: `Watch for new markets about ${arg}`, words: arg }];
    case "/daily": return ["agent_create", { kind: "brief", goal: "A daily brief of my markets", schedule: "daily" }];
    case "/agents": return ["agent_list", {}];
    case "/notes": return ["agent_notes", { agent_id: Number(arg) }];
    case "/note": return ["agent_note", { agent_id: Number(rest[0]), text: rest.slice(1).join(" ") }];
    case "/pause": return ["agent_pause", { agent_id: Number(arg), paused: true }];
    case "/resume": return ["agent_pause", { agent_id: Number(arg), paused: false }];
    default: return ["unknown", cmd];
  }
}

function entry(line) {
  const el = document.createElement("div");
  el.className = "entry";
  el.innerHTML = `<div class="cmdline">› <b>${esc(line)}</b></div><div class="out">Working…</div>`;
  $("#log").appendChild(el);
  $("#log").scrollTop = $("#log").scrollHeight;
  return el.querySelector(".out");
}

async function run(line) {
  const p = parse(line);
  if (!p) return;
  const out = entry(line);
  const [tool, args] = p;
  if (tool === "help") {
    out.innerHTML = table([{ t: "Command" }, { t: "What it does" }], HELP.map(([a, b]) => [`<code>${esc(a)}</code>`, esc(b)])) +
      `<p class="small" style="margin-top:8px">Plain words without a slash compare odds across venues.</p>`;
    return;
  }
  if (tool === "unknown") {
    out.className = "out err";
    out.textContent = `Unknown command ${args}. Type /help.`;
    return;
  }
  try {
    const d = await call(tool, args);
    out.innerHTML = (R[tool] || ((x) => `<pre>${esc(JSON.stringify(x, null, 1))}</pre>`))(d);
    if (tool.startsWith("agent_")) loadAgents();
  } catch (e) {
    out.className = "out err";
    out.textContent = e.message;
  }
  $("#log").scrollTop = $("#log").scrollHeight;
}

$("#form").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("#cmd").value;
  $("#cmd").value = "";
  run(v);
});
$("#chips").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (b) run(b.dataset.c);
});
$("#clear").addEventListener("click", () => ($("#log").innerHTML = ""));

// ---------------------------------------------------------------- key + client setup
function provider() {
  return window.bitkeep?.ethereum || window.ethereum || null;
}

async function getKey() {
  const p = provider();
  if (!p) return toast("Install Bitget Wallet and reload to connect.", true);
  try {
    const [address] = await p.request({ method: "eth_requestAccounts" });
    const m = await (await fetch(`/api/key/message?address=${address}`)).json();
    const hex = "0x" + [...new TextEncoder().encode(m.message)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const signature = await p.request({ method: "personal_sign", params: [hex, address] });
    const r = await fetch("/api/key", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address, issued: m.issued, signature, label: "web" }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || "Please sign again to get your key");
    key = j.key;
    try {
      localStorage.setItem(KEY_STORE, key);
    } catch (_) {}
    toast("Key created. It also lives in this browser.");
    showKey(address);
  } catch (e) {
    toast(e.message || String(e), true);
  }
}

function showKey(address) {
  $("#key-none").hidden = !!key;
  $("#key-have").hidden = !key;
  $("#who").className = key ? "pill ok" : "pill";
  $("#who-name").textContent = key ? (address ? `${address.slice(0, 6)}…${address.slice(-4)}` : "Key loaded") : "Sign in for a key";
  $("#connect").hidden = !!key;
  if (!key) return;
  const url = mcpUrl();
  $("#mcp-url").value = url;
  $("#code-cmd").textContent = `claude mcp add --transport http sibilla ${url}`;
  $("#cursor-json").textContent = JSON.stringify({ mcpServers: { sibilla: { url } } }, null, 2);
  loadAgents();
}

$("#get-key").addEventListener("click", getKey);
$("#connect").addEventListener("click", getKey);
$("#copy-url").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("#mcp-url").value);
    toast("Copied. Keep it private: anyone with it can read your notes.");
  } catch (_) {
    $("#mcp-url").select();
  }
});
$("#forget-key").addEventListener("click", async () => {
  if (!key) return;
  await fetch("/api/key/revoke", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key }) });
  key = null;
  try {
    localStorage.removeItem(KEY_STORE);
  } catch (_) {}
  showKey();
  toast("Key revoked.");
});
$("#client-tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  document.querySelectorAll("#client-tabs button").forEach((x) => x.classList.toggle("on", x === b));
  document.querySelectorAll("[data-howto]").forEach((x) => (x.hidden = x.dataset.howto !== b.dataset.cl));
});

async function loadAgents() {
  if (!key) return;
  try {
    const d = await call("agent_list", {});
    if (!d.agents.length) {
      $("#agents").innerHTML = `<div class="small">Start an agent: try <code>/alert 10</code>, <code>/watch ETH</code> or <code>/daily</code>.</div>`;
      return;
    }
    const withNotes = await Promise.all(
      d.agents.slice(0, 8).map(async (g) => {
        let last = null;
        try {
          last = (await call("agent_notes", { agent_id: g.id, limit: 1 })).notes[0];
        } catch (_) {}
        return { g, last };
      })
    );
    $("#agents").innerHTML = withNotes
      .map(
        ({ g, last }) =>
          `<div class="agent"><b>#${g.id} · ${esc(g.goal)}</b><div class="meta">${esc(g.kind)} · ${esc(g.schedule)} · ${esc(g.status)}${g.lastRun ? " · ran " + when(g.lastRun) : " · not run yet"}</div>${
            last ? `<div class="last">${esc(last.text)}</div>` : ""
          }</div>`
      )
      .join("");
  } catch (_) {}
}
$("#refresh-agents").addEventListener("click", loadAgents);

$("#public-url").textContent = `${location.origin}/mcp/public`;
showKey();
run("/brief");
