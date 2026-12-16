// Landing page: reveal on scroll, chapter highlight, token bar, live ticker, contract addresses.
const $ = (s) => document.querySelector(s);

// nav turns solid after the hero
const nav = $("#nav");
const onScroll = () => nav.classList.toggle("solid", window.scrollY > 10);
window.addEventListener("scroll", onScroll, { passive: true });
onScroll();

// reveal + highlight current chapter
const io = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (e.isIntersecting) {
        e.target.classList.add("seen");
        if (e.target.classList.contains("chapter") && e.target.id) {
          document.querySelectorAll(".chapters a").forEach((a) =>
            a.classList.toggle("on", a.getAttribute("href") === "#" + e.target.id)
          );
        }
      }
    }
  },
  { threshold: 0.12 }
);
const watch = (root) => root.querySelectorAll(".reveal, .chapter").forEach((el) => io.observe(el));
watch(document);

const short = (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");
const cents = (m) => (m == null ? "—" : Math.round(m / 10_000) + "¢");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const leftText = (t) => {
  const mins = Math.max(0, Math.round((t - Date.now() / 1000) / 60));
  if (mins >= 48 * 60) return `closes in ${Math.round(mins / 1440)}d`;
  if (mins > 90) return `closes in ${Math.round(mins / 60)}h`;
  return `closes in ${mins}m`;
};

async function boot() {
  let cfg = null;
  try {
    cfg = await (await fetch("/api/config")).json();
  } catch (_) {
    return;
  }
  if (cfg.tokenAddress) {
    $("#tb-text").textContent = "on Robinhood Chain";
    $("#tb-ca").textContent = cfg.tokenAddress;
    $("#ca2").textContent = cfg.tokenAddress;
    $("#ca3").textContent = cfg.tokenAddress;
    const copy = $("#tb-copy");
    copy.hidden = false;
    copy.onclick = async () => {
      await navigator.clipboard.writeText(cfg.tokenAddress);
      copy.textContent = "Copied";
      setTimeout(() => (copy.textContent = "Copy"), 1500);
    };
  }
  if (cfg.vaultRule) $("#vault-rule").textContent = cfg.vaultRule;

  const ex = cfg.explorer?.replace(/\/$/, "");
  const rows = [
    ["Exchange", cfg.exchange],
    ["PriceFeed", cfg.feed],
    [cfg.usdSymbol || "USDG", cfg.usd],
    ["Team wallet", cfg.teamWallet],
  ].filter(([, a]) => a && !/^0x0{40}$/.test(a));
  if (rows.length) {
    $("#addresses").innerHTML =
      `<div class="log-row"><b>${esc(cfg.chainName)}${cfg.testnet ? " · testnet" : ""}</b><ul>` +
      rows
        .map(([n, a]) => `<li>${esc(n)}: <a href="${ex}/address/${a}" target="_blank" rel="noopener"><code>${short(a)}</code></a></li>`)
        .join("") +
      `</ul></div>`;
  }

  // live ticker band: up to four priced markets
  try {
    const { markets } = await (await fetch("/api/markets")).json();
    const priced = markets.filter((x) => x.mid != null);
    const pick = (priced.length ? priced : markets).slice(0, 4);
    if (pick.length) {
      const tickName = (q) => {
        const m = String(q).match(/\b([A-Z][A-Z0-9]{1,6})\b[^$]*\$([\d,.]+)/);
        return m ? `${m[1]} &gt; ${m[2]}` : esc(String(q).slice(0, 28));
      };
      $("#lp-ticker").innerHTML =
        `<a class="t-lab" href="app.html">MARKETS ↗</a>` +
        pick
          .map((x) => `<a class="t-cell" href="app.html" title="${esc(x.question)}">
            <span class="t-q">${tickName(x.question)}</span>
            <span class="t-p">YES <b>${cents(x.mid != null ? x.mid + 10_000 : null)}</b> · NO <b>${cents(x.mid != null ? 1_000_000 - x.mid + 10_000 : null)}</b> · ${leftText(x.closeTime).replace("closes in ", "")}</span>
          </a>`)
          .join("");
      $("#live").hidden = false;
    }
  } catch (_) {}
}
boot();
