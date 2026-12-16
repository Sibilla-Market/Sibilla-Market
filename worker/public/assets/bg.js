// Sibilla: a faint field of numbers that drifts slowly behind every page.
// It draws on one fixed canvas, rises a little with scroll, and now and then a
// cell flips to a green Y or a cream N. With reduced motion it stays still.
(() => {
  if (window.__sibBg) return;
  window.__sibBg = true;

  const reduce = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const canvas = document.createElement("canvas");
  canvas.id = "bgfx";
  canvas.setAttribute("aria-hidden", "true");
  document.body.prepend(canvas);
  const ctx = canvas.getContext("2d");
  const off = document.createElement("canvas");
  const octx = off.getContext("2d");

  const CW = 17;            // cell width, css px
  const RH = 22;            // row height, css px
  const DENSITY = 0.22;     // share of cells that hold a character
  const SPEED = 9;          // upward drift, px per second
  const PARALLAX = 0.22;    // extra rise per px scrolled
  const CHARS = ["0", "1", "0", "1", "0", "1", "1", "0", "¢", "·", "·"];
  const ALPHA = [0.03, 0.05, 0.075];
  const FONT = '500 12px "JetBrains Mono", ui-monospace, monospace';

  let W = 0, H = 0, dpr = 1, cols = 0, rows = 0, base = null;
  const edits = new Map();  // "row:col" -> [char, alphaIndex] or null
  const pulses = [];

  const hash = (r, c, s) => {
    let x = (r * 374761393 + c * 668265263 + s * 2147483647) | 0;
    x = Math.imul(x ^ (x >>> 13), 1274126177);
    return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
  };
  const cell = (r, c) => {
    const k = r + ":" + c;
    if (edits.has(k)) return edits.get(k);
    if (hash(r, c, 1) > DENSITY) return null;
    const ch = CHARS[Math.floor(hash(r, c, 2) * CHARS.length)];
    const a = ch === "·" ? 0 : Math.floor(hash(r, c, 3) * ALPHA.length);
    return [ch, a];
  };

  const drawCell = (r, c, clear) => {
    const y = (r - base) * RH;
    if (clear) octx.clearRect(c * CW, y, CW, RH);
    const v = cell(r, c);
    if (!v) return;
    octx.fillStyle = `rgba(237,234,227,${ALPHA[v[1]]})`;
    octx.fillText(v[0], c * CW + CW / 2, y + RH / 2);
  };
  const redraw = () => {
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    octx.clearRect(0, 0, W, rows * RH);
    octx.font = FONT;
    octx.textAlign = "center";
    octx.textBaseline = "middle";
    for (let r = base; r < base + rows; r++) for (let c = 0; c < cols; c++) drawCell(r, c, false);
  };

  const size = () => {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = window.innerWidth;
    H = window.innerHeight;
    cols = Math.ceil(W / CW) + 1;
    rows = Math.ceil(H / RH) + 2;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    off.width = Math.round(W * dpr);
    off.height = Math.round(rows * RH * dpr);
    base = null;
  };

  const t0 = performance.now();
  let last = 0, lastEdit = 0, lastPulse = 0;

  const frame = (now) => {
    const t = (now - t0) / 1000;
    const shift = (reduce ? 0 : t * SPEED) + (reduce ? 0 : window.scrollY * PARALLAX);
    const b = Math.floor(shift / RH);
    const frac = shift - b * RH;
    if (b !== base) {
      base = b;
      for (const k of edits.keys()) if (+k.split(":")[0] < base - 2) edits.delete(k);
      redraw();
    }

    if (!reduce && now - lastEdit > 90) {
      lastEdit = now;
      octx.font = FONT;
      const n = Math.max(2, Math.round(cols * rows * 0.0025));
      for (let i = 0; i < n; i++) {
        const r = base + Math.floor(Math.random() * rows);
        const c = Math.floor(Math.random() * cols);
        const v = Math.random() < 0.55 ? null : [CHARS[Math.floor(Math.random() * 8)], Math.floor(Math.random() * 3)];
        edits.set(r + ":" + c, v);
        drawCell(r, c, true);
      }
    }
    if (!reduce && now - lastPulse > 650 && pulses.length < 6) {
      lastPulse = now;
      const r = base + 1 + Math.floor(Math.random() * (rows - 2));
      const c = Math.floor(Math.random() * cols);
      if (!cell(r, c)) pulses.push({ r, c, ch: Math.random() < 0.5 ? "Y" : "N", start: now, dur: 1600 + Math.random() * 1400 });
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(off, 0, Math.round(-frac * dpr));

    if (pulses.length) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.font = FONT;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let i = pulses.length - 1; i >= 0; i--) {
        const p = pulses[i];
        const k = (now - p.start) / p.dur;
        if (k >= 1) { pulses.splice(i, 1); continue; }
        const a = Math.sin(Math.PI * k);
        ctx.fillStyle = p.ch === "Y" ? `rgba(43,212,143,${0.34 * a})` : `rgba(237,234,227,${0.26 * a})`;
        ctx.fillText(p.ch, p.c * CW + CW / 2, (p.r - base) * RH - frac + RH / 2);
      }
    }
  };

  const loop = (now) => {
    if (now - last >= 33) { last = now; frame(now); }
    requestAnimationFrame(loop);
  };

  let rt = 0;
  window.addEventListener("resize", () => {
    clearTimeout(rt);
    rt = setTimeout(() => { size(); frame(performance.now()); }, 120);
  });
  size();
  frame(performance.now());
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { base = null; frame(performance.now()); });
  if (!reduce) requestAnimationFrame(loop);
})();

// Testnet notice on every page, so nobody takes the play money for real money.
// It comes from /api/config and is absent on mainnet.
(async () => {
  try {
    const c = await (await fetch("/api/config")).json();
    if (!c.testnet) return;
    const b = document.createElement("div");
    b.className = "testbar";
    b.setAttribute("role", "note");
    b.innerHTML =
      '<b>Testnet preview</b><span>Play money only, nothing here has real value.</span><a href="https://faucet.testnet.chain.robinhood.com" target="_blank" rel="noopener">Get test ETH for gas ↗</a>';
    document.body.append(b);
    document.body.classList.add("has-testbar");
  } catch (_) {}
})();
