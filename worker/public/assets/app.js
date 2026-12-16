// Sibilla trading app. Plain ES module, no build step.
import {
  createPublicClient,
  createWalletClient,
  custom,
  http,
  defineChain,
  BaseError,
  ContractFunctionRevertedError,
} from "https://cdn.jsdelivr.net/npm/viem@2.21.54/+esm";
import { EXCHANGE_ABI, FEED_ABI, ERC20_ABI } from "./abi.js";

const ONE = 1_000_000n;
const HALF = 10_000n;
const FEE_BPS = 200n;
const BPS = 10_000n;
const ZERO = /^0x0{40}$/;

const S = {
  cfg: null,
  chain: null,
  pub: null,
  wallet: null,
  account: null,
  provider: null,
  dec: 6,
  markets: [],
  sel: null,
  side: "yes",
  mode: "buy",
  legs: [],
  held: {}, // marketId -> { yes, no }
  kind: "all", // market filter: all | crypto | stock
  stocks: null, // the wallet's Robinhood stock tokens, once read
};

// ---------------------------------------------------------------- helpers
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const mulUp = (a, p) => (a * p + ONE - 1n) / ONE;
const feeOf = (a) => (a * FEE_BPS + BPS - 1n) / BPS;
const toBase = (str) => {
  const s = String(str || "").trim().replace(",", ".");
  if (!/^\d*\.?\d*$/.test(s) || s === "" || s === ".") return 0n;
  const [i, f = ""] = s.split(".");
  return BigInt(i || "0") * 10n ** BigInt(S.dec) + BigInt((f + "0".repeat(S.dec)).slice(0, S.dec) || "0");
};
const usd = (b, digits = 2) =>
  (Number(b) / 10 ** S.dec).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const cents = (m) => (m == null ? "—" : `${(Number(m) / 10_000).toFixed(0)}¢`);
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
const left = (t) => {
  const s = t - Math.floor(Date.now() / 1000);
  if (s <= 0) return "closed";
  if (s < 3600) return `closes in ${Math.ceil(s / 60)}m`;
  if (s < 86400 * 2) return `closes in ${Math.round(s / 3600)}h`;
  return `closes in ${Math.round(s / 86400)}d`;
};
const txLink = (h) => `${S.cfg.explorer.replace(/\/$/, "")}/tx/${h}`;

function toast(msg, err = false, ms = 5000) {
  const t = $("#toast");
  t.innerHTML = msg;
  t.className = "toast show" + (err ? " err" : "");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.className = "toast"), ms);
}

const FRIENDLY = {
  ExposureCap: "The vault can't take more of this side in this market right now. Try a smaller amount.",
  VaultTooSmall: "The vault doesn't have enough free liquidity for this trade.",
  Slippage: "The price moved. Try again.",
  QuoteExpired: "The signed price expired before your wallet sent it. Try again.",
  QuoteFromFuture: "Your clock and the chain disagree. Try again in a moment.",
  PricesFrozen: "Trading is paused for safety right now.",
  MarketClosed: "This market has closed.",
  PriceOutOfRange: "This side is too close to 0¢ or 99¢ to trade.",
  InsufficientShares: "You don't hold that many shares.",
  NotFinal: "The result isn't final yet.",
  NothingToRedeem: "Nothing to redeem here.",
  NoEdge: "This parlay would pay less than its stake.",
  DuplicateLeg: "A parlay can use each market only once.",
  BadLegs: "A parlay needs 2 to 5 legs.",
  AlreadySettled: "Already settled.",
};

function explain(e) {
  if (e instanceof BaseError) {
    const rev = e.walk((x) => x instanceof ContractFunctionRevertedError);
    const name = rev?.data?.errorName;
    if (name && FRIENDLY[name]) return FRIENDLY[name];
    if (name) return name;
    if (/rejected|denied/i.test(e.shortMessage || "")) return "You cancelled in the wallet.";
    return e.shortMessage || e.message;
  }
  return e?.message || String(e);
}

// ---------------------------------------------------------------- chain + wallet
async function boot() {
  try {
    S.cfg = await (await fetch("/api/config")).json();
  } catch (_) {
    $("#mkts").innerHTML = `<div class="empty">Reconnecting to Sibilla. Refresh in a moment.</div>`;
    return;
  }
  const c = S.cfg;
  S.chain = defineChain({
    id: c.chainId,
    name: c.chainName,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [c.rpcUrl] } },
    blockExplorers: { default: { name: "Explorer", url: c.explorer } },
  });
  S.pub = createPublicClient({ chain: S.chain, transport: http(c.rpcUrl) });
  $("#v-rule").textContent = c.vaultRule || "";
  $("#kinds").hidden = !c.stocks;
  if (ZERO.test(c.exchange || "0x0000000000000000000000000000000000000000")) {
    $("#mkts").innerHTML = `<div class="empty">Markets open soon.</div>`;
    return;
  }
  try {
    S.dec = Number(await S.pub.readContract({ address: c.usd, abi: ERC20_ABI, functionName: "decimals" }));
  } catch (_) {}
  document.querySelectorAll("[id$='-label'], .field span").forEach((el) => {
    el.textContent = el.textContent.replace("USDG", c.usdSymbol || "USDG");
  });
  await loadMarkets();
  setInterval(loadMarkets, 15_000);
  // a trade drafted by the terminal arrives as ?market=&side=&mode=&amt=
  const qp = new URLSearchParams(location.search);
  if (qp.get("market")) {
    const m = S.markets.find((x) => x.marketId === qp.get("market").toLowerCase());
    if (m) {
      S.sel = m;
      S.side = qp.get("side") === "no" ? "no" : "yes";
      S.mode = qp.get("mode") === "sell" ? "sell" : "buy";
      if (qp.get("amt")) $("#t-amt").value = qp.get("amt");
      renderMarkets();
      renderTrade();
    } else toast("That market has closed. Pick another one.", true);
  }
  loadVault();
  const p = getProvider();
  if (p) {
    try {
      const accts = await p.request({ method: "eth_accounts" });
      if (accts?.length) await connect();
    } catch (_) {}
  }
  if (location.hash === "#vault") showTab("vault");
}

function getProvider() {
  return window.bitkeep?.ethereum || window.ethereum || null;
}

async function ensureChain(p) {
  const want = "0x" + S.cfg.chainId.toString(16);
  const have = await p.request({ method: "eth_chainId" });
  if (have?.toLowerCase() === want) return;
  try {
    await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: want }] });
  } catch (e) {
    if (e?.code === 4902 || /unrecognized|not added|unknown chain/i.test(e?.message || "")) {
      await p.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: want,
            chainName: S.cfg.chainName,
            rpcUrls: [S.cfg.rpcUrl],
            nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
            blockExplorerUrls: [S.cfg.explorer],
          },
        ],
      });
    } else throw e;
  }
}

async function connect() {
  const p = getProvider();
  if (!p) {
    toast("Install Bitget Wallet (or any EVM wallet) and reload to connect.", true);
    return;
  }
  try {
    const [account] = await p.request({ method: "eth_requestAccounts" });
    await ensureChain(p);
    S.provider = p;
    S.account = account;
    S.wallet = createWalletClient({ chain: S.chain, transport: custom(p), account });
    $("#connect").textContent = short(account);
    $("#net-pill").className = "pill ok";
    $("#net-name").textContent = S.cfg.chainName;
    $("#bal-pill").hidden = false;
    $("#faucet").hidden = !S.cfg.testnet;
    if (!p._sib) {
      p._sib = true;
      p.on?.("accountsChanged", () => location.reload());
      p.on?.("chainChanged", () => location.reload());
    }
    await refreshAccount();
    renderTrade();
    renderParlay();
    loadStocks();
  } catch (e) {
    toast(explain(e), true);
  }
}

async function refreshAccount() {
  if (!S.account) return;
  const bal = await S.pub.readContract({ address: S.cfg.usd, abi: ERC20_ABI, functionName: "balanceOf", args: [S.account] });
  $("#bal").textContent = `${usd(bal)} ${S.cfg.usdSymbol}`;
  await loadPositions();
}

async function send(address, abi, functionName, args, label) {
  const { request } = await S.pub.simulateContract({ account: S.account, address, abi, functionName, args });
  const hash = await S.wallet.writeContract(request);
  toast(`${label}: sent. <a href="${txLink(hash)}" target="_blank" rel="noopener">View</a>`, false, 20000);
  const r = await S.pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error("The transaction was reverted onchain. Try again in a moment.");
  toast(`${label}: done. <a href="${txLink(hash)}" target="_blank" rel="noopener">View</a>`);
  return hash;
}

async function ensureAllowance(amount) {
  const have = await S.pub.readContract({
    address: S.cfg.usd,
    abi: ERC20_ABI,
    functionName: "allowance",
    args: [S.account, S.cfg.exchange],
  });
  if (have >= amount) return;
  await send(S.cfg.usd, ERC20_ABI, "approve", [S.cfg.exchange, amount], `Approve ${S.cfg.usdSymbol}`);
}

async function fetchQuote(marketId) {
  const r = await fetch(`/api/quote?market=${marketId}`);
  const q = await r.json();
  if (!r.ok) throw new Error(q.error || "Price is updating");
  return { mid: BigInt(q.mid), timestamp: BigInt(q.timestamp), sig: q.sig };
}

// ---------------------------------------------------------------- markets
async function loadMarkets() {
  try {
    const { markets } = await (await fetch("/api/markets")).json();
    S.markets = markets;
    renderMarkets();
    renderStocks();
    if (S.sel) {
      const fresh = markets.find((m) => m.marketId === S.sel.marketId);
      if (fresh) S.sel = fresh;
      renderTrade();
    }
    renderParlay();
  } catch (_) {
    $("#mkts").innerHTML = `<div class="empty">Couldn't read the markets. Retrying…</div>`;
  }
}

function renderMarkets() {
  const box = $("#mkts");
  if (!S.markets.length) {
    box.innerHTML = `<div class="empty">New HIP-4 outcomes are mirrored every few minutes. Fresh markets will appear here.</div>`;
    return;
  }
  const shown = S.markets.filter((m) => S.kind === "all" || (m.kind || "crypto") === S.kind);
  if (!shown.length) {
    box.innerHTML = `<div class="empty">No ${S.kind === "stock" ? "stock" : "crypto"} market is open right now. New ones are added when their HIP-4 order book is deep enough.</div>`;
    return;
  }
  box.innerHTML = shown
    .map((m) => {
      const yes = m.mid != null ? BigInt(m.mid) + HALF : null;
      const no = m.mid != null ? ONE - BigInt(m.mid) + HALF : null;
      const pct = m.mid != null ? (m.mid / 10_000).toFixed(0) : null;
      const sel = S.sel?.marketId === m.marketId ? " sel" : "";
      return `<div class="mkt${sel}" data-id="${m.marketId}">
        <div>
          <p class="q">${esc(m.question)}</p>
          <div class="meta"><span>${left(m.closeTime)}</span><span class="mal">${pct != null ? pct + "% chance" : "updating"}</span><span>HIP-4 #${m.outcome}</span>${m.kind === "stock" ? "<span>Stock</span>" : ""}${m.mid != null && !tradable(m) ? `<span title="${esc(whyNot(m))}">not tradable now</span>` : ""}</div>
          <div class="bar"><i style="width:${pct ?? 0}%"></i></div>
        </div>
        <div class="sides">
          <button class="side-btn yes" data-act="yes"><span>Yes</span><span>${cents(yes)}</span></button>
          <button class="side-btn no" data-act="no"><span>No</span><span>${cents(no)}</span></button>
          <button class="side-btn add" data-act="leg" title="Add to parlay">＋</button>
        </div>
      </div>`;
    })
    .join("");
}

$("#mkts").addEventListener("click", (e) => {
  const card = e.target.closest(".mkt");
  if (!card) return;
  const m = S.markets.find((x) => x.marketId === card.dataset.id);
  const act = e.target.closest("button")?.dataset.act;
  if (act === "leg") return addLeg(m, true);
  S.sel = m;
  if (act === "yes" || act === "no") S.side = act;
  S.mode = "buy";
  renderMarkets();
  renderTrade();
});

$("#kinds").addEventListener("click", (e) => {
  const b = e.target.closest("[data-kind]");
  if (!b) return;
  S.kind = b.dataset.kind;
  document.querySelectorAll("#kinds button").forEach((x) => x.classList.toggle("on", x === b));
  renderMarkets();
});

// ---------------------------------------------------------------- Robinhood stock tokens (read only)
// The tokens live on Robinhood Chain mainnet. Their balances are read there with one call, also
// when Sibilla itself runs on testnet. Nothing is ever moved or approved.
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const UI_MULTIPLIER_ABI = [{ type: "function", name: "uiMultiplier", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }];

async function loadStocks() {
  if (!S.cfg.stocks || !S.account) return;
  try {
    const { rpcUrl, stocks } = await (await fetch("/api/stocks")).json();
    const c = createPublicClient({ transport: http(rpcUrl) });
    const multi = (contracts) => c.multicall({ contracts, multicallAddress: MULTICALL3, batchSize: 100_000 });
    const bal = await multi(stocks.map((s) => ({ address: s.token, abi: ERC20_ABI, functionName: "balanceOf", args: [S.account] })));
    if (bal.every((b) => b.status !== "success")) throw new Error("no balances");
    const held = stocks.map((s, i) => ({ ...s, raw: bal[i].result ?? 0n })).filter((s) => s.raw > 0n);
    // shares = token amount x uiMultiplier / 1e18 (ERC-8056: splits and dividends)
    const mul = held.length ? await multi(held.map((s) => ({ address: s.token, abi: UI_MULTIPLIER_ABI, functionName: "uiMultiplier" }))) : [];
    S.stocks = held.map((s, i) => ({ ...s, shares: mul[i].status === "success" ? Number((s.raw * mul[i].result) / 10n ** 18n) / 1e18 : null }));
  } catch (_) {
    S.stocks = null; // the panel stays hidden; trading does not depend on it
  }
  renderStocks();
}

function renderStocks() {
  const panel = $("#stocks");
  if (!S.stocks?.length) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const rest = [];
  const rows = [];
  for (const s of S.stocks) {
    // the tradable market closest to 50% sits closest to today's price
    const m = S.markets
      .filter((x) => x.kind === "stock" && x.underlying === s.underlying && tradable(x))
      .sort((a, b) => Math.abs(a.mid - 500_000) - Math.abs(b.mid - 500_000))[0];
    const have = `<b>${s.shares == null ? "" : s.shares.toLocaleString("en-US", { maximumFractionDigits: 4 }) + " "}${esc(s.symbol)}</b> <span class="small">${esc(s.name)}</span>`;
    if (!m) {
      rest.push(s.symbol);
      continue;
    }
    const via = s.underlying !== s.symbol ? ` (${esc(s.underlying)} follows a similar index)` : "";
    rows.push(`<div class="stk"><div>${have}<p class="small">No on this market${via} pays 1 ${esc(S.cfg.usdSymbol)} per share if the price is at or below $${m.level.toLocaleString("en-US", { maximumFractionDigits: 6 })} when it ${left(m.closeTime)}.</p></div>
        <button class="btn btn-ghost" data-hedge="${m.marketId}" style="padding:8px 14px">See No at ${cents(priceOf(m.mid, "no", "buy"))}</button></div>`);
  }
  $("#stocks-b").innerHTML =
    rows.join("") +
    (rest.length ? `<div class="stk"><div><p class="small" style="margin:0">No open market right now on your ${esc(rest.slice(0, 8).join(", "))}${rest.length > 8 ? ` and ${rest.length - 8} more` : ""}.</p></div></div>` : "") +
    (!rows.length ? "" : `<p class="small" style="margin:12px 0 0">These markets settle on the Hyperliquid perp price, which can differ from your token's price, so No offsets a fall only in part. This is information, not advice.</p>`);
}

$("#stocks-b").addEventListener("click", (e) => {
  const b = e.target.closest("[data-hedge]");
  const m = b && S.markets.find((x) => x.marketId === b.dataset.hedge);
  if (!m) return;
  S.sel = m;
  S.side = "no";
  S.mode = "buy";
  renderMarkets();
  renderTrade();
  $("#trade").scrollIntoView({ behavior: "smooth", block: "nearest" });
});

// ---------------------------------------------------------------- trade panel
// Same bounds as the server's /api/quote (MIN_MID / MAX_MID / MAX_SPREAD in src/index.js):
// outside 2%..98%, or with a HIP-4 book wider than 10 cents, the server refuses to price the market.
const MIN_MID = 20_000;
const MAX_MID = 980_000;
const MAX_SPREAD = 100_000;
const tooWide = (m) => m?.bid != null && m?.ask != null && m.ask - m.bid > MAX_SPREAD;
function tradable(m) {
  return m != null && m.mid != null && m.mid >= MIN_MID && m.mid <= MAX_MID && !tooWide(m);
}
function whyNot(m) {
  if (!m) return "Market closed";
  if (m.mid == null) return "Price updating";
  if (tooWide(m)) return `The HIP-4 order book is too thin right now (${((m.ask - m.bid) / 10_000).toFixed(0)}¢ wide). Try again in a few minutes.`;
  return `Too one-sided (${(m.mid / 10_000).toFixed(1)}% chance). Trading is open between 2% and 98%.`;
}

function priceOf(mid, side, mode) {
  if (mid == null) return null;
  const sideMid = side === "yes" ? BigInt(mid) : ONE - BigInt(mid);
  return mode === "buy" ? sideMid + HALF : sideMid - HALF;
}

function renderTrade() {
  const m = S.sel;
  $("#t-empty").hidden = !!m;
  $("#t-form").hidden = !m;
  if (!m) return;
  $("#t-q").textContent = m.question;
  $("#t-close").textContent = left(m.closeTime);
  $("#t-src").hidden = m.kind !== "stock";
  if (m.kind === "stock")
    $("#t-src").textContent = `Settles on the average ${m.underlying} perp price on Hyperliquid over the last 60 to 90 seconds before closing. It is not a share or a Robinhood stock token.`;
  $("#t-yes").textContent = cents(priceOf(m.mid, "yes", S.mode));
  $("#t-no").textContent = cents(priceOf(m.mid, "no", S.mode));
  document.querySelectorAll("[data-side]").forEach((b) => {
    b.classList.toggle("on", b.dataset.side === S.side);
  });
  document.querySelectorAll("[data-mode]").forEach((b) => {
    const on = b.dataset.mode === S.mode;
    b.classList.toggle("on", on);
    b.classList.toggle("yes", on && S.mode === "buy");
    b.classList.toggle("no", on && S.mode === "sell");
  });
  $("#t-amt-label").textContent = S.mode === "buy" ? `Spend (${S.cfg.usdSymbol})` : "Shares to sell";
  const price = priceOf(m.mid, S.side, S.mode);
  const kv = $("#t-kv");
  const go = $("#t-go");
  if (price == null || price < 10_000n || price > 990_000n) {
    kv.innerHTML = `<span>Price</span><span>updating</span>`;
    go.disabled = true;
    go.textContent = "Price updating";
    return;
  }
  if (!tradable(m)) {
    kv.innerHTML = `<span>Price</span><span>not tradable now</span>
      <span>Why</span><span>${esc(whyNot(m))}</span>`;
    go.disabled = true;
    go.textContent = "Not tradable now";
    return;
  }
  const amt = toBase($("#t-amt").value);
  if (S.mode === "buy") {
    const shares = (amt * ONE) / price;
    const cost = mulUp(shares, price);
    const fee = feeOf(cost);
    kv.innerHTML = `<span>Price per share</span><span>${cents(price)}</span>
      <span>Shares</span><span>${usd(shares)}</span>
      <span>Fee (2%)</span><span>${usd(fee)}</span>
      <span>Total</span><span>${usd(cost + fee)} ${S.cfg.usdSymbol}</span>
      <span>Pays if ${S.side === "yes" ? "Yes" : "No"}</span><span class="big">${usd(shares)} ${S.cfg.usdSymbol}</span>`;
  } else {
    const held = S.held[m.marketId]?.[S.side] ?? 0n;
    const proceeds = (amt * price) / ONE;
    const fee = feeOf(proceeds);
    kv.innerHTML = `<span>You hold</span><span>${usd(held)} ${S.side === "yes" ? "Yes" : "No"}</span>
      <span>Price per share</span><span>${cents(price)}</span>
      <span>Fee (2%)</span><span>${usd(fee)}</span>
      <span>You receive</span><span class="big">${usd(proceeds > fee ? proceeds - fee : 0n)} ${S.cfg.usdSymbol}</span>`;
  }
  go.disabled = false;
  go.textContent = !S.account
    ? "Connect wallet"
    : `${S.mode === "buy" ? "Buy" : "Sell"} ${S.side === "yes" ? "Yes" : "No"}`;
}

document.querySelectorAll("[data-side]").forEach((b) =>
  b.addEventListener("click", () => {
    S.side = b.dataset.side;
    renderTrade();
  })
);
document.querySelectorAll("[data-mode]").forEach((b) =>
  b.addEventListener("click", () => {
    S.mode = b.dataset.mode;
    if (S.mode === "sell" && S.sel) {
      const held = S.held[S.sel.marketId]?.[S.side] ?? 0n;
      $("#t-amt").value = held > 0n ? (Number(held) / 10 ** S.dec).toString() : "";
    }
    renderTrade();
  })
);
$("#t-amt").addEventListener("input", renderTrade);

$("#t-go").addEventListener("click", async () => {
  if (!S.account) return connect();
  const m = S.sel;
  const btn = $("#t-go");
  btn.disabled = true;
  try {
    const yes = S.side === "yes";
    const amt = toBase($("#t-amt").value);
    if (amt === 0n) throw new Error("Enter an amount.");
    if (S.mode === "buy") {
      // shares are sized so their cost never exceeds the amount (+1 unit of rounding),
      // so this allowance covers any fresh price
      const maxCost = amt + 1n;
      await ensureAllowance(maxCost + feeOf(maxCost));
      const q = await fetchQuote(m.marketId);
      const price = priceOf(q.mid, S.side, "buy");
      const shares = (amt * ONE) / price;
      if (shares === 0n) throw new Error("Amount too small.");
      await send(S.cfg.exchange, EXCHANGE_ABI, "buy", [m.marketId, yes, shares, price, q], `Buy ${yes ? "Yes" : "No"}`);
    } else {
      const q = await fetchQuote(m.marketId);
      const price = priceOf(q.mid, S.side, "sell");
      await send(S.cfg.exchange, EXCHANGE_ABI, "sell", [m.marketId, yes, amt, price, q], `Sell ${yes ? "Yes" : "No"}`);
    }
    await refreshAccount();
    loadVault();
  } catch (e) {
    toast(explain(e), true, 8000);
  } finally {
    btn.disabled = false;
    renderTrade();
  }
});

// ---------------------------------------------------------------- parlay
function addLeg(m, yes) {
  if (!m) return;
  if (S.legs.find((l) => l.marketId === m.marketId)) return toast("That market is already in your parlay.");
  if (S.legs.length >= 5) return toast("A parlay holds at most 5 legs.", true);
  S.legs.push({ marketId: m.marketId, yes });
  renderParlay();
  toast(`Added to parlay (${S.legs.length}/5).`);
}

function legMarket(l) {
  return S.markets.find((m) => m.marketId === l.marketId);
}

function renderParlay() {
  const cnt = $("#legs-count");
  cnt.hidden = S.legs.length === 0;
  cnt.textContent = S.legs.length;
  const box = $("#legs");
  if (!S.legs.length) {
    box.innerHTML = `<div class="empty">Add legs from the Markets tab with the ＋ button.</div>`;
  } else {
    box.innerHTML = S.legs
      .map((l, i) => {
        const m = legMarket(l);
        const price = m ? priceOf(m.mid, l.yes ? "yes" : "no", "buy") : null;
        const warn = tradable(m) ? "" : `<span class="mal">⚠ ${esc(whyNot(m))}</span>`;
        return `<div class="mkt" style="margin-bottom:8px">
          <div><p class="q">${esc(m?.question ?? "Closed market")}</p><div class="meta"><span>${m ? left(m.closeTime) : ""}</span><span class="mal">${cents(price)}</span>${warn}</div></div>
          <div class="sides">
            <button class="side-btn ${l.yes ? "yes" : "no"}" data-flip="${i}">${l.yes ? "Yes" : "No"}</button>
            <button class="side-btn add" data-del="${i}" title="Remove">✕</button>
          </div></div>`;
      })
      .join("");
  }
  const stake = toBase($("#p-stake").value);
  let combined = ONE;
  let ok = S.legs.length >= 2;
  let blocked = 0;
  for (const l of S.legs) {
    const m = legMarket(l);
    const p = m ? priceOf(m.mid, l.yes ? "yes" : "no", "buy") : null;
    if (!tradable(m) || p == null || p > 990_000n) {
      ok = false;
      blocked++;
    } else combined = mulUp(combined, p);
  }
  const payout = ok && combined > 0n ? (stake * ONE) / combined : 0n;
  $("#p-kv").innerHTML = `<span>Legs</span><span>${S.legs.length} / 5</span>
    <span>Combined price</span><span>${ok ? (Number(combined) / 1e4).toFixed(2) + "¢" : "—"}</span>
    <span>Fee (2% of stake)</span><span>${usd(feeOf(stake))}</span>
    <span>Pays if all win</span><span class="big">${ok ? usd(payout) + " " + S.cfg?.usdSymbol : "—"}</span>
    <span>Multiplier</span><span>${ok && stake > 0n ? (Number(payout) / Number(stake)).toFixed(2) + "×" : "—"}</span>`;
  const go = $("#p-go");
  go.disabled = !ok;
  go.textContent =
    S.legs.length < 2
      ? "Add at least 2 legs"
      : blocked
        ? `${blocked} leg${blocked > 1 ? "s" : ""} not tradable now (see ⚠)`
        : !S.account
          ? "Connect wallet"
          : "Buy parlay";
}

$("#legs").addEventListener("click", (e) => {
  const flip = e.target.closest("[data-flip]");
  const del = e.target.closest("[data-del]");
  if (flip) S.legs[+flip.dataset.flip].yes = !S.legs[+flip.dataset.flip].yes;
  if (del) S.legs.splice(+del.dataset.del, 1);
  renderParlay();
});
$("#p-stake").addEventListener("input", renderParlay);

$("#p-go").addEventListener("click", async () => {
  if (!S.account) return connect();
  const btn = $("#p-go");
  btn.disabled = true;
  try {
    const stake = toBase($("#p-stake").value);
    if (stake === 0n) throw new Error("Enter a stake.");
    await ensureAllowance(stake + feeOf(stake));
    const quotes = [];
    for (const l of S.legs) quotes.push(await fetchQuote(l.marketId));
    let combined = ONE;
    let sides = 0;
    S.legs.forEach((l, i) => {
      combined = mulUp(combined, priceOf(quotes[i].mid, l.yes ? "yes" : "no", "buy"));
      if (!l.yes) sides |= 1 << i;
    });
    const payout = (stake * ONE) / combined;
    await send(
      S.cfg.exchange,
      EXCHANGE_ABI,
      "buyParlay",
      [S.legs.map((l) => l.marketId), sides, stake, payout, quotes],
      "Parlay"
    );
    S.legs = [];
    renderParlay();
    await refreshAccount();
    loadVault();
  } catch (e) {
    toast(explain(e), true, 8000);
  } finally {
    btn.disabled = false;
    renderParlay();
  }
});

// ---------------------------------------------------------------- portfolio
// Vault log and parlay openings: the keeper copies them into the database every 5 minutes
// (/api/events). Only the blocks since then are read from the chain here, so this keeps working
// however long ago the contracts were deployed.
async function getLogsSafe(event, args) {
  try {
    const qs = new URLSearchParams({ names: event.name });
    const account = args?.owner || args?.from || args?.to;
    if (account) qs.set("account", account);
    const r = await fetch(`/api/events?${qs}`);
    const j = await r.json();
    if (!r.ok || j.indexedTo == null) throw new Error("not indexed yet");
    const key = (x) => `${x.transactionHash}:${x.logIndex}`;
    const out = j.events.map((e) => ({
      transactionHash: e.tx,
      logIndex: e.log_index,
      blockNumber: BigInt(e.block),
      ts: e.ts,
      args: {
        from: e.account,
        to: e.account,
        owner: e.account,
        amount: e.amount == null ? 0n : BigInt(e.amount),
        id: e.parlay_id == null ? undefined : BigInt(e.parlay_id),
      },
    }));
    // newer blocks the keeper has not copied yet, read in slices from the chain
    try {
      const seen = new Set(out.map(key));
      const tail = await getLogsFromChain(event, args, BigInt(j.indexedTo) + 1n);
      for (const l of tail) if (!seen.has(key(l))) out.push(l);
    } catch (_) {}
    return out;
  } catch (_) {
    return getLogsFromChain(event, args);
  }
}

async function getLogsFromChain(event, args, fromBlock) {
  const from = fromBlock ?? BigInt(S.cfg.deployBlock || 0);
  const params = { address: S.cfg.exchange, event, args, fromBlock: from, toBlock: "latest" };
  try {
    return await S.pub.getLogs(params);
  } catch (_) {
    // some public RPCs cap the range: walk back in chunks
    const latest = await S.pub.getBlockNumber();
    const out = [];
    const step = 90_000n; // public RPCs cap a log query at 100,000 blocks
    for (let to = latest; to >= from && out.length < 500 && latest - to < 2_000_000n; to -= step) {
      const fromB = to - step + 1n > from ? to - step + 1n : from;
      try {
        out.push(...(await S.pub.getLogs({ ...params, fromBlock: fromB, toBlock: to })));
      } catch (_) {
        break;
      }
    }
    return out;
  }
}
const ev = (name) => EXCHANGE_ABI.find((x) => x.type === "event" && x.name === name);

async function loadPositions() {
  if (!S.account) return;
  let all = [];
  try {
    const a = await (await fetch("/api/markets?status=all")).json();
    all = a.markets;
  } catch (_) {}
  const byId = new Map();
  for (const m of [...S.markets, ...all]) byId.set(m.marketId, { ...byId.get(m.marketId), ...m });
  const list = [...byId.values()];
  const rows = await Promise.all(
    list.map(async (m) => {
      const [y, n] = await Promise.all([
        S.pub.readContract({ address: S.cfg.exchange, abi: EXCHANGE_ABI, functionName: "yesOf", args: [m.marketId, S.account] }),
        S.pub.readContract({ address: S.cfg.exchange, abi: EXCHANGE_ABI, functionName: "noOf", args: [m.marketId, S.account] }),
      ]);
      S.held[m.marketId] = { yes: y, no: n };
      if (y === 0n && n === 0n) return null;
      let final = false,
        f = null;
      if (m.closeTime <= Date.now() / 1000) {
        const r = await S.pub.readContract({ address: S.cfg.feed, abi: FEED_ABI, functionName: "resultOf", args: [m.marketId] });
        final = r[0];
        f = BigInt(r[1]);
      }
      return { m, y, n, final, f };
    })
  );
  const pos = rows.filter(Boolean);
  S.finalPositions = pos.filter((p) => p.final).map((p) => p.m.marketId);
  $("#positions").innerHTML = pos.length
    ? `<table class="t"><thead><tr><th>Market</th><th class="num">Yes</th><th class="num">No</th><th class="num">Worth now</th><th></th></tr></thead><tbody>${pos
        .map(({ m, y, n, final, f }) => {
          let worth = "—";
          if (final) worth = usd((y * f) / ONE + (n * (ONE - f)) / ONE);
          else if (m.mid != null) worth = "~" + usd((y * BigInt(m.mid)) / ONE + (n * (ONE - BigInt(m.mid))) / ONE);
          const action = final
            ? `<button class="btn btn-mal" data-redeem="${m.marketId}" style="padding:6px 12px">Redeem</button>`
            : m.closeTime > Date.now() / 1000
              ? `<button class="btn btn-ghost" data-sell="${m.marketId}" style="padding:6px 12px">Sell</button>`
              : `<span class="small">waiting for result</span>`;
          return `<tr><td style="font-family:var(--display);font-size:18px">${esc(m.question)}</td><td class="num">${usd(y)}</td><td class="num">${usd(n)}</td><td class="num">${worth}</td><td class="num">${action}</td></tr>`;
        })
        .join("")}</tbody></table>`
    : `<div class="empty">Your shares will show here.</div>`;
  loadParlays();
}

$("#positions").addEventListener("click", async (e) => {
  const r = e.target.closest("[data-redeem]");
  const s = e.target.closest("[data-sell]");
  if (r) {
    try {
      await send(S.cfg.exchange, EXCHANGE_ABI, "redeem", [r.dataset.redeem], "Redeem");
      await refreshAccount();
    } catch (err) {
      toast(explain(err), true);
    }
  }
  if (s) {
    S.sel = S.markets.find((m) => m.marketId === s.dataset.sell);
    const h = S.held[s.dataset.sell];
    S.side = h?.yes > 0n ? "yes" : "no";
    S.mode = "sell";
    $("#t-amt").value = (Number(h?.[S.side] ?? 0n) / 10 ** S.dec).toString();
    showTab("markets");
    renderMarkets();
    renderTrade();
  }
});

$("#redeem-all").addEventListener("click", async () => {
  for (const id of S.finalPositions || []) {
    try {
      await send(S.cfg.exchange, EXCHANGE_ABI, "redeem", [id], "Redeem");
    } catch (err) {
      toast(explain(err), true);
    }
  }
  refreshAccount();
});

async function loadParlays() {
  if (!S.account) return;
  const logs = await getLogsSafe(ev("ParlayOpened"), { owner: S.account });
  if (!logs.length) {
    $("#parlays").innerHTML = `<div class="empty">Your parlays will show here.</div>`;
    return;
  }
  const items = await Promise.all(
    logs.map(async (l) => {
      const id = l.args.id;
      const p = await S.pub.readContract({ address: S.cfg.exchange, abi: EXCHANGE_ABI, functionName: "getParlay", args: [id] });
      let allFinal = true;
      for (let i = 0; i < Number(p.legs); i++) {
        const r = await S.pub.readContract({ address: S.cfg.feed, abi: FEED_ABI, functionName: "resultOf", args: [p.markets[i]] });
        if (!r[0]) allFinal = false;
      }
      return { id, p, allFinal };
    })
  );
  $("#parlays").innerHTML = `<table class="t"><thead><tr><th>#</th><th class="num">Legs</th><th class="num">Stake</th><th class="num">Pays if all win</th><th></th></tr></thead><tbody>${items
    .reverse()
    .map(
      ({ id, p, allFinal }) =>
        `<tr><td>${id}</td><td class="num">${p.legs}</td><td class="num">${usd(p.stake)}</td><td class="num">${usd(p.payout)}</td><td class="num">${
          p.settled
            ? `<span class="small">settled</span>`
            : allFinal
              ? `<button class="btn btn-mal" data-settle="${id}" style="padding:6px 12px">Settle</button>`
              : `<span class="small">open</span>`
        }</td></tr>`
    )
    .join("")}</tbody></table>`;
}

$("#parlays").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-settle]");
  if (!b) return;
  try {
    await send(S.cfg.exchange, EXCHANGE_ABI, "settleParlay", [BigInt(b.dataset.settle)], "Settle parlay");
    refreshAccount();
  } catch (err) {
    toast(explain(err), true);
  }
});

// ---------------------------------------------------------------- vault
async function loadVault() {
  if (!S.pub || ZERO.test(S.cfg.exchange || "")) return;
  const read = (fn) => S.pub.readContract({ address: S.cfg.exchange, abi: EXCHANGE_ABI, functionName: fn });
  try {
    const [free, risk, max, team] = await Promise.all([read("vaultFree"), read("vaultAtRisk"), read("maxExposure"), read("teamAccrued")]);
    $("#v-free").textContent = usd(free);
    $("#v-risk").textContent = usd(risk);
    $("#v-max").textContent = usd(max);
    $("#v-team").textContent = usd(team);
  } catch (_) {}
  try {
    const [dep, wd, claims] = await Promise.all([
      getLogsSafe(ev("VaultDeposit")),
      getLogsSafe(ev("VaultWithdraw")),
      getLogsSafe(ev("TeamFeesClaimed")),
    ]);
    const rows = [
      ...dep.map((l) => ({ l, kind: "Top-up", who: l.args.from, amt: l.args.amount, sign: "+" })),
      ...wd.map((l) => ({ l, kind: "Withdrawal", who: l.args.to, amt: l.args.amount, sign: "−" })),
      ...claims.map((l) => ({ l, kind: "Team fees claimed", who: l.args.to, amt: l.args.amount, sign: "" })),
    ]
      .sort((a, b) => Number(b.l.blockNumber - a.l.blockNumber))
      .slice(0, 50);
    const times = await Promise.all(
      rows.map((r) => (r.l.ts ? r.l.ts : S.pub.getBlock({ blockNumber: r.l.blockNumber }).then((b) => b.timestamp).catch(() => null)))
    );
    $("#v-log").innerHTML = rows.length
      ? `<table class="t"><thead><tr><th>When</th><th>What</th><th>Wallet</th><th class="num">Amount</th><th></th></tr></thead><tbody>${rows
          .map(
            (r, i) =>
              `<tr><td>${times[i] ? new Date(Number(times[i]) * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC" : ""}</td><td>${r.kind}</td><td><code>${short(r.who)}</code></td><td class="num">${r.sign}${usd(r.amt)}</td><td class="num"><a href="${txLink(r.l.transactionHash)}" target="_blank" rel="noopener">tx</a></td></tr>`
          )
          .join("")}</tbody></table>`
      : `<div class="empty">Vault top-ups will show here.</div>`;
  } catch (_) {
    $("#v-log").innerHTML = `<div class="empty">Couldn't read the vault log from the RPC.</div>`;
  }
}

$("#v-go").addEventListener("click", async () => {
  if (!S.account) return connect();
  try {
    const amt = toBase($("#v-amt").value);
    if (amt === 0n) throw new Error("Enter an amount.");
    await ensureAllowance(amt);
    await send(S.cfg.exchange, EXCHANGE_ABI, "deposit", [amt], "Vault top-up");
    loadVault();
    refreshAccount();
  } catch (e) {
    toast(explain(e), true);
  }
});

// ---------------------------------------------------------------- tabs, connect, faucet
function showTab(name) {
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
  document.querySelectorAll("[data-view]").forEach((v) => (v.hidden = v.dataset.view !== name));
  $("#title").textContent = { markets: "Markets", parlay: "Parlay", portfolio: "Portfolio", vault: "The vault" }[name];
  const sub = $("#title-sub");
  if (sub)
    sub.textContent = {
      markets: "Yes or No on Hyperliquid HIP-4 outcomes, priced at the mid ± 1¢, paid in USDG.",
      parlay: "Tie two to five outcomes into one ticket. Every leg must win.",
      portfolio: "Your shares and parlays, read straight from the chain.",
      vault: "The other side of every trade. Its money and its log are public.",
    }[name];
  if (name === "vault") loadVault();
  if (name === "portfolio") loadPositions();
}
document.querySelectorAll("#tabs button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
$("#connect").addEventListener("click", connect);
$("#faucet").addEventListener("click", async () => {
  try {
    await send(S.cfg.usd, ERC20_ABI, "mint", [S.account, 1000n * 10n ** BigInt(S.dec)], "Test USDG");
    refreshAccount();
  } catch (e) {
    toast(explain(e), true);
  }
});

boot();
