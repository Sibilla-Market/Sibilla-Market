// Sibilla: brings the big Y/N glyph in the hero to life.
// The leaf grows from the stem to the tip, light runs along it every few seconds,
// a few letters flicker, and the leaf sways a little over still background digits.
// The static <pre> stays in the HTML; with reduced motion it is left as it is.
(() => {
  const pre = document.querySelector("pre.glyph");
  if (!pre || pre.dataset.live) return;
  if (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const KIND = { "#2BD48F": "Y", "#1F8A5F": "y", "#EDEAE3": "N", "#9A968E": "n", "#3A3935": "b" };
  const rows = [[]];
  const walk = (node, kind) => {
    for (const n of node.childNodes) {
      if (n.nodeType === 3) {
        for (const ch of n.textContent) {
          if (ch === "\n") rows.push([]);
          else rows[rows.length - 1].push({ ch, k: ch === " " ? null : kind || "b" });
        }
      } else if (n.nodeType === 1) {
        const m = /color:\s*(#[0-9a-f]{6})/i.exec(n.getAttribute("style") || "");
        walk(n, m ? KIND[m[1].toUpperCase()] || "b" : kind);
      }
    }
  };
  walk(pre, null);
  while (rows.length && !rows[rows.length - 1].length) rows.pop();
  const R = rows.length, C = Math.max(...rows.map((r) => r.length));

  // two layers on the same grid: still background digits, and the leaf on top
  const stack = document.createElement("div");
  stack.className = "glyph-stack";
  stack.setAttribute("role", "img");
  stack.setAttribute("aria-label", pre.getAttribute("aria-label") || "Sibilla");
  const back = document.createElement("pre");
  const leafEl = document.createElement("pre");
  back.className = "glyph g-back";
  leafEl.className = "glyph g-leaf";
  back.setAttribute("aria-hidden", "true");
  leafEl.setAttribute("aria-hidden", "true");

  const leaf = [], digits = [];
  let p0 = Infinity, p1 = -Infinity;
  rows.forEach((row, r) => {
    for (let c = 0; c < C; c++) {
      const cell = row[c] || { ch: " ", k: null };
      const isLeaf = cell.k && cell.k !== "b";
      const bs = document.createElement("span");
      const ls = document.createElement("span");
      if (cell.k === "b") { bs.textContent = cell.ch; bs.className = "g-b"; digits.push(bs); }
      else bs.textContent = " ";
      if (isLeaf) {
        ls.textContent = cell.ch;
        ls.className = "g-" + cell.k + " g-off";
        const p = c * 0.65 - r * 1.08;   // along the stem-to-tip direction
        p0 = Math.min(p0, p); p1 = Math.max(p1, p);
        leaf.push({ el: ls, k: cell.k, ch: cell.ch, p, r, c, t: 0, state: 0, light: 0 });
      } else ls.textContent = " ";
      back.appendChild(bs);
      leafEl.appendChild(ls);
    }
    if (r < R - 1) { back.appendChild(document.createTextNode("\n")); leafEl.appendChild(document.createTextNode("\n")); }
  });
  if (!leaf.length) return;
  let stem = leaf[0];
  for (const L of leaf) {
    L.t = (L.p - p0) / ((p1 - p0) || 1);
    L.at = 200 + L.t * 1300 + Math.random() * 180;     // when it appears
    L.settle = L.at + 120 + Math.random() * 160;       // when it shows its real letter
    if (L.t < stem.t) stem = L;
  }
  leafEl.style.transformOrigin = `${((stem.c + 0.5) / C) * 100}% ${((stem.r + 0.5) / R) * 100}%`;

  stack.append(back, leafEl);
  pre.dataset.live = "1";
  pre.replaceWith(stack);

  const SCR = ["0", "1", "1", "0", "¢"];
  const cls = (L) => "g-" + L.k + (L.light ? " g-l" + L.light : "");
  const t0 = performance.now();
  let visible = true, last = 0, lastFlick = 0, lastDigit = 0, grown = false;
  if ("IntersectionObserver" in window) new IntersectionObserver((e) => { visible = e[0].isIntersecting; }).observe(stack);

  const FLOW = 2600, REST = 2600;
  const tick = (now) => {
    requestAnimationFrame(tick);
    if (!visible || now - last < 33) return;
    last = now;
    const ms = now - t0;

    if (!grown) {
      let done = true;
      for (const L of leaf) {
        if (L.state === 2) continue;
        done = false;
        if (L.state === 0 && ms >= L.at) {
          L.state = 1;
          L.el.textContent = SCR[Math.floor(Math.random() * SCR.length)];
          L.el.className = "g-" + (L.k === "Y" || L.k === "y" ? "y" : "n") + " g-in";
        } else if (L.state === 1 && ms >= L.settle) {
          L.state = 2;
          L.el.textContent = L.ch;
          L.el.className = cls(L);
        }
      }
      if (done) { grown = true; leafEl.classList.add("g-sway"); }
      return;
    }

    // light running from the stem to the tip
    const cyc = (ms - 1900) % (FLOW + REST);
    const band = cyc < FLOW ? -0.15 + (cyc / FLOW) * 1.3 : 9;
    for (const L of leaf) {
      const d = Math.abs(L.t - band);
      const light = d < 0.06 ? 2 : d < 0.15 ? 1 : 0;
      if (light !== L.light) { L.light = light; L.el.className = cls(L); }
    }

    // a letter flickers now and then
    if (now - lastFlick > 700) {
      lastFlick = now;
      const L = leaf[Math.floor(Math.random() * leaf.length)];
      L.el.textContent = SCR[Math.floor(Math.random() * SCR.length)];
      setTimeout(() => { L.el.textContent = L.ch; }, 140 + Math.random() * 120);
    }
    // background digits shimmer
    if (digits.length && now - lastDigit > 160) {
      lastDigit = now;
      for (let i = 0; i < 2; i++) {
        const d = digits[Math.floor(Math.random() * digits.length)];
        d.textContent = ["0", "1", "0", "1", "¢", "·"][Math.floor(Math.random() * 6)];
      }
    }
  };
  requestAnimationFrame(tick);
})();
