// Shared interface helpers: labels, colours, tooltips, canvas pan/zoom.

export const $ = id => document.getElementById(id);
export const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
export const fmt = (x, d = 0) => Number(x).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d });

// ------------------------------------------------------------------ outbound links
// Names of units and concepts link out to PALP or P-LOD; the choice is the
// viewer's and is remembered between visits.
const DEST_KEY = "pne.linkDest";
let dest = "palp";
try { dest = localStorage.getItem(DEST_KEY) || dest; } catch { /* storage unavailable */ }
export const DESTS = { palp: "PALP", plod: "P-LOD" };
export const getDest = () => dest;
export function setDest(d) {
  if (!(d in DESTS)) return;
  dest = d;
  try { localStorage.setItem(DEST_KEY, d); } catch { /* storage unavailable */ }
}
export const extUrl = (id, d = dest) => (d === "plod"
  ? `https://p-lod.org/id/${encodeURIComponent(id)}`
  : `https://palp.art/browse/${encodeURIComponent(id)}`);
export const ext = (id, text, title = "") =>
  `<a class="ext" href="${extUrl(id)}" target="_blank" rel="noopener" title="${esc((title ? title + " — " : "") + "open in " + DESTS[dest])}">${esc(text)}</a>`;

// ------------------------------------------------------------------ colour
// Categorical slots in fixed order (validated set). Communities beyond the
// eighth share a neutral grey; the legend still lists and selects them.
export const SLOTS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
export const OTHER = "#a9a9a9";
export const ISOLATE = "#d4d4d4";
export const commColor = c => (c === 0 ? ISOLATE : c <= SLOTS.length ? SLOTS[c - 1] : OTHER);

// Sequential single-hue ramp (blue, light -> dark), interpolated.
const RAMP = ["#f4f8fd", "#cce3fd", "#9dc8f7", "#6aabf1", "#338ced", "#2370cd", "#1757ac", "#0e3d7e"];
const rampRGB = RAMP.map(h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)));
export function seq(t) {
  t = Math.max(0, Math.min(1, t)) * (rampRGB.length - 1);
  const i = Math.min(rampRGB.length - 2, Math.floor(t)), f = t - i;
  return rampRGB[i].map((v, k) => Math.round(v + (rampRGB[i + 1][k] - v) * f));
}
export const seqCss = t => `rgb(${seq(t).join(",")})`;
export const SEQ_LUT = Array.from({ length: 256 }, (_, i) => seq(i / 255));

// Diverging ramp for signed measures: red (below chance) - grey - blue (above).
// t in [-1, 1].
const DIV_NEG = ["#efefef", "#f7c6c3", "#ee8f8a", "#e0504c", "#b8292b", "#7f1416"].map(h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)));
const DIV_POS = ["#efefef", "#b6d5f8", "#6aabf1", "#257de0", "#1757ac", "#0e3d7e"].map(h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)));
function ramp(stops, t) {
  t = Math.max(0, Math.min(1, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(t)), f = t - i;
  return stops[i].map((v, k) => Math.round(v + (stops[i + 1][k] - v) * f));
}
export const div = t => (t < 0 ? ramp(DIV_NEG, -t) : ramp(DIV_POS, t));
export const divCss = t => `rgb(${div(t).join(",")})`;

// ------------------------------------------------------------------ labels
const ROMAN = ["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"];

// r7-i5-p27-space-6d -> "VII.5.27 · 6d"; r7-i5 -> "VII.5"; r7 -> "Region VII"
export function unitCode(id) {
  const m = /^r(\d+)(?:-i(\d+))?(?:-p([^-]+))?(?:-space-(.+))?$/.exec(id);
  if (!m) return id;
  const [, r, i, p, s] = m;
  const reg = ROMAN[+r] || r;
  if (!i) return `Region ${reg}`;
  let out = `${reg}.${i}`;
  if (p) out += `.${p}`;
  if (s) out += ` · ${s.replace(/-/g, " ")}`;
  return out;
}

export function makeNamer(catalogue) {
  const { units, concepts } = catalogue;
  const titleOf = id => {
    const u = units.get(id);
    if (!u) return "";
    if (u.titles.length) return u.titles[0];
    if (u.type === "space" && u.parent) return units.get(u.parent)?.titles[0] || "";
    return "";
  };
  return {
    // short label for canvases and lists
    short(entity, id) {
      if (entity === "concept") return concepts.get(id)?.label || id;
      return unitCode(id);
    },
    // longer label with title / characterisation
    long(entity, id) {
      if (entity === "concept") return concepts.get(id)?.label || id;
      const u = units.get(id), t = titleOf(id);
      let s = unitCode(id);
      if (u?.characterization) s += ` (${u.characterization})`;
      if (t) s += ` — ${t}`;
      return s;
    },
    links(entity, id) {
      const out = [`<a href="${extUrl(id, "palp")}" target="_blank" rel="noopener">PALP</a>`,
                   `<a href="${extUrl(id, "plod")}" target="_blank" rel="noopener">P-LOD</a>`];
      const wd = entity === "concept" && concepts.get(id)?.wikidata;
      if (wd) out.push(`<a href="${esc(wd)}" target="_blank" rel="noopener">Wikidata</a>`);
      return out.join(" · ");
    },
  };
}

// ------------------------------------------------------------------ tooltip
const tip = () => $("tip");
export function showTip(ev, html) {
  const t = tip();
  t.innerHTML = html;
  t.hidden = false;
  const w = t.offsetWidth, h = t.offsetHeight;
  let x = ev.clientX + 14, y = ev.clientY + 14;
  if (x + w > innerWidth - 8) x = ev.clientX - w - 14;
  if (y + h > innerHeight - 8) y = ev.clientY - h - 14;
  t.style.left = x + "px"; t.style.top = y + "px";
}
export const hideTip = () => { tip().hidden = true; };

// ------------------------------------------------------------------ canvas
// HiDPI canvas sized to its CSS box. Returns the 2D context in CSS pixels.
export function fitCanvas(canvas, cssW, cssH) {
  const dpr = window.devicePixelRatio || 1;
  canvas.style.width = cssW + "px"; canvas.style.height = cssH + "px";
  canvas.width = Math.round(cssW * dpr); canvas.height = Math.round(cssH * dpr);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

// Pan (drag) and zoom (wheel / pinch-trackpad) for a canvas. `view` holds
// {k, x, y}; screen = world * k + (x, y). Calls redraw() on change and
// onClick(ev) for a click without drag.
export function panZoom(canvas, view, redraw, { onClick, onMove, onLeave, onUser } = {}) {
  let drag = null;
  canvas.addEventListener("wheel", ev => {
    ev.preventDefault();
    const r = canvas.getBoundingClientRect(), mx = ev.clientX - r.left, my = ev.clientY - r.top;
    const f = Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0015));
    const k = Math.max(0.05, Math.min(400, view.k * f));
    view.x = mx - (mx - view.x) * (k / view.k);
    view.y = my - (my - view.y) * (k / view.k);
    view.k = k;
    onUser?.(); redraw();
  }, { passive: false });
  canvas.addEventListener("pointerdown", ev => {
    drag = { x: ev.clientX, y: ev.clientY, vx: view.x, vy: view.y, moved: false };
    canvas.setPointerCapture(ev.pointerId);
  });
  canvas.addEventListener("pointermove", ev => {
    if (drag) {
      const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      if (drag.moved) { view.x = drag.vx + dx; view.y = drag.vy + dy; onUser?.(); hideTip(); redraw(); return; }
    }
    onMove?.(ev);
  });
  canvas.addEventListener("pointerup", ev => {
    const d = drag; drag = null;
    if (d && !d.moved) onClick?.(ev);
  });
  canvas.addEventListener("pointerleave", () => { if (!drag) onLeave?.(); });
}

export function localPoint(canvas, ev) {
  const r = canvas.getBoundingClientRect();
  return { x: ev.clientX - r.left, y: ev.clientY - r.top };
}

// Size for a main canvas: fills its container's width, bounded height.
export function stageSize(el, aspect = 0.72, maxH = 760) {
  const w = Math.max(320, el.clientWidth);
  return { w, h: Math.round(Math.min(maxH, Math.max(360, w * aspect, innerHeight - 260))) };
}
