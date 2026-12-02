// Views. Each render(ctx) draws one tab from the current analysis ctx.A.
import { loadGeometry } from "./data.js";
import { $, esc, fmt, ext, commColor, SLOTS, OTHER, ISOLATE, seqCss, SEQ_LUT, div, divCss, showTip, hideTip, fitCanvas, panZoom, localPoint, stageSize } from "./ui.js";

let cx = null;                       // latest ctx
let matrixOrder = "community";
const hl = new Set();                // highlighted communities (legend)
let hlKey = "";

const ENT = {
  unit: { one: "unit", many: "units" },
  concept: { one: "concept", many: "concepts" },
};
const levelWord = (level, plural) => plural ? { space: "spaces", property: "properties", insula: "insulae", region: "regions" }[level] : level;
const rowWord = (A, plural = true) => (A.entity === "unit" ? levelWord(A.level, plural) : plural ? "concepts" : "concept");
const featWord = (A, plural = true) => (A.entity === "unit" ? (plural ? "concepts" : "concept") : levelWord(A.level, plural));

// Delegated focus links: any element with data-focus="<id>".
document.addEventListener("click", ev => {
  if (ev.target.closest("a.ext")) return;            // outbound link: let it open, don't select
  const el = ev.target.closest("[data-focus]");
  if (el && cx) { ev.preventDefault(); cx.setFocus(el.dataset.focus || null); }
  const hb = ev.target.closest("[data-hl]");
  if (hb && cx) {
    ev.preventDefault();
    const c = +hb.dataset.hl;
    if (hb.dataset.goto) { hl.clear(); hl.add(c); }
    else if (ev.shiftKey || ev.metaKey) { hl.has(c) ? hl.delete(c) : hl.add(c); }
    else if (hl.size === 1 && hl.has(c)) hl.clear();
    else { hl.clear(); hl.add(c); }
    VIEWS.render(cx.S.tab, cx);
  }
  const go = ev.target.closest("[data-goto]");
  if (go && cx) { ev.preventDefault(); cx.S.tab = go.dataset.goto; document.querySelector(`#tabs button[data-tab="${go.dataset.goto}"]`)?.click(); }
});

// ------------------------------------------------------------------ shared derived data
function comms(A) {
  if (A._comms) return A._comms;
  const grand = A.featTotals.reduce((a, b) => a + b, 0) || 1;
  const list = [];
  for (let c = 0; c <= A.nComm; c++) list.push({ c, members: [], feat: new Map(), total: 0 });
  A.labels.forEach((c, i) => {
    const g = list[c];
    g.members.push(i);
    g.total += A.totals[i];
    for (const [f, v] of A.rowFeat[i]) g.feat.set(f, (g.feat.get(f) || 0) + v);
  });
  for (const g of list) {
    g.members.sort((a, b) => A.totals[b] - A.totals[a]);
    g.top = [...g.feat].sort((a, b) => b[1] - a[1]);
    g.distinct = g.top
      .map(([f, v]) => [f, v, (v / (g.total || 1)) / (A.featTotals[f] / grand)])
      .filter(([, v]) => v >= 3).sort((a, b) => b[2] - a[2]);
    // "characteristic": frequent and over-represented (count x log lift, lift > 1)
    g.charac = g.top
      .map(([f, v]) => [f, v, (v / (g.total || 1)) / (A.featTotals[f] / grand)])
      .filter(([, , l]) => l > 1).map(([f, v, l]) => [f, v * Math.log(l)]).sort((a, b) => b[1] - a[1]);
  }
  A._comms = list;
  return list;
}

function commDesc(A, g, k = 3) {
  const src = g.charac.length ? g.charac : g.top;
  const names = src.slice(0, k).map(([f]) => cx.namer.short(A.featEntity, A.featIds[f]));
  return names.join(", ");
}

function neighbours(A, i, k = 12) {
  const n = A.n, out = [];
  for (let j = 0; j < n; j++) if (j !== i) out.push(j);
  out.sort((a, b) => A.sim[i * n + b] - A.sim[i * n + a]);
  return out.slice(0, k);
}

function syncHl(A) {
  if (hlKey !== A.netKey) { hl.clear(); hlKey = A.netKey; }
}

function legendHTML(A) {
  const list = comms(A);
  const rows = list.slice(1).map(g => `<button data-hl="${g.c}" class="${hl.has(g.c) ? "on" : hl.size ? "dim" : ""}" title="Click to highlight; shift-click to add">
      <i class="sw" style="background:${commColor(g.c)}"></i><span>${g.c}</span><span class="desc">${esc(commDesc(A, g))}</span><span class="n">${g.members.length}</span></button>`);
  if (list[0].members.length) rows.push(`<button data-hl="0" class="${hl.has(0) ? "on" : hl.size ? "dim" : ""}"><i class="sw" style="background:${ISOLATE}"></i><span>Unlinked</span><span class="n">${list[0].members.length}</span></button>`);
  const note = A.nComm > SLOTS.length ? `<p class="note">Communities after the ${SLOTS.length}th share grey; highlight one to pick it out.</p>` : "";
  return `<div class="block"><h3>Communities</h3><div class="legend">${rows.join("")}</div>${note}</div>`;
}

function focusHTML(A) {
  const { S, namer } = cx;
  if (!S.focus || !A.idx.has(S.focus)) {
    return `<div class="block"><p class="note">Click a ${rowWord(A, false)} to select it and see what it ${A.entity === "unit" ? "depicts" : "is depicted in"} and what it is most similar to. Underlined names open in the destination chosen at top right.</p></div>`;
  }
  const i = A.idx.get(S.focus), id = S.focus;
  const feats = [...A.rowFeat[i]].sort((a, b) => b[1] - a[1]).slice(0, 10);
  const fmax = feats[0]?.[1] || 1;
  const nb = neighbours(A, i, 10);
  const c = A.labels[i];
  return `<div class="block">
    <h3>${ext(id, namer.long(A.entity, id))}</h3>
    <p class="note">${namer.links(A.entity, id)} · <a href="#" data-focus="">clear</a></p>
    <p><i class="sw" style="display:inline-block;vertical-align:-1px;background:${commColor(c)}"></i>
      ${c ? `Community ${c}` : "Unlinked"} · total ${fmt(A.totals[i])} · ${A.rowFeat[i].size} ${featWord(A)} · ${A.degree[i]} links</p>
    <h3>${A.entity === "unit" ? "Depicts" : "Depicted in"}</h3>
    <div class="bars">${feats.map(([f, v]) => `<span>${ext(A.featIds[f], namer.short(A.featEntity, A.featIds[f]), namer.long(A.featEntity, A.featIds[f]))}</span>
        <span><i class="b" style="display:block;width:${(100 * v / fmax).toFixed(1)}%"></i></span><span class="v">${fmt(v)}</span>`).join("")}</div>
    ${A.rowFeat[i].size > feats.length ? `<p class="note">…and ${A.rowFeat[i].size - feats.length} more</p>` : ""}
  </div>
  <div class="block"><h3>Most similar (${esc(A.measureLabel)})</h3>
    <table class="t"><tbody>${nb.map(j => `<tr class="click" data-focus="${esc(A.ids[j])}"><td><i class="sw" style="display:inline-block;background:${commColor(A.labels[j])}"></i></td>
      <td>${ext(A.ids[j], namer.long(A.entity, A.ids[j]))}</td><td class="r">${A.scale(A.sim[i * A.n + j])}</td></tr>`).join("")}</tbody></table></div>
  ${A.signed ? avoidedHTML(A, i) : ""}`;
}

// Presence counts for the signed measures: how often a pair is found together
// (observed) and how often it would be if independent (expected = a*b/N).
const presence = A => A._pres || (A._pres = A.rowFeat.map(m => m.size));
function together(A, i, j) {
  const [x, y] = A.rowFeat[i].size < A.rowFeat[j].size ? [A.rowFeat[i], A.rowFeat[j]] : [A.rowFeat[j], A.rowFeat[i]];
  let n = 0;
  for (const f of x.keys()) if (y.has(f)) n++;
  return n;
}
const expected = (A, i, j) => presence(A)[i] * presence(A)[j] / A.featIds.length;
// A below-chance value is only shown as such when at least one co-occurrence
// would be expected; otherwise absence says nothing ("too rare to tell").
const tooRare = (A, i, j) => expected(A, i, j) < 1;

// Strongest negative association (signed measures only).
function avoidedHTML(A, i, k = 8) {
  const n = A.n, out = [];
  for (let j = 0; j < n; j++) if (j !== i && A.sim[i * n + j] < 0 && !tooRare(A, i, j)) out.push(j);
  out.sort((a, b) => A.sim[i * n + a] - A.sim[i * n + b] || expected(A, i, b) - expected(A, i, a));
  const rows = out.slice(0, k);
  if (!rows.length) return `<div class="block"><h3>Below chance</h3><p class="note">Nothing is found with it clearly less often than chance.</p></div>`;
  return `<div class="block"><h3>Below chance (${esc(A.measureLabel)})</h3>
    <p class="note">Found together less often than expected if independent (observed / expected). Pairs expected together less than once are left out. Not used for links.</p>
    <table class="t"><tbody>${rows.map(j => `<tr class="click" data-focus="${esc(A.ids[j])}"><td><i class="sw" style="display:inline-block;background:${commColor(A.labels[j])}"></i></td>
      <td>${ext(A.ids[j], cx.namer.long(A.entity, A.ids[j]))}</td><td class="r note">${together(A, i, j)} / ${expected(A, i, j).toFixed(1)}</td><td class="r">${A.scale(A.sim[i * n + j])}</td></tr>`).join("")}</tbody></table></div>`;
}

const needData = el => { el.innerHTML = `<div class="empty">No data for this selection. Choose at least one subject category.</div>`; };

// ------------------------------------------------------------------ overview
// The overview walks through the process with the current settings, so the
// network is read as the result of a sequence of choices, not on its own.
const MEASURE_TEXT = {
  brainerd_robinson: f => `compares the percentage make-up of two profiles: 200 when the ${f} occur in the same proportions, 0 when nothing is shared. It responds to relative emphasis, not to size.`,
  cosine: f => `compares the direction of two count vectors: 1 when counts of ${f} are proportional, 0 when nothing is shared. Frequent ${f} weigh more than rare ones.`,
  jaccard: f => `uses presence only: the number of shared ${f} divided by the number found in either. One occurrence counts as much as a hundred.`,
  mutual_information: f => `uses presence only and asks how much knowing whether one is present among the ${f} tells you about the other, in bits, counting shared absences as well as shared presences. MI has no direction, so it is signed here: negative when the pair is found together less often than chance. Pairs that are both common can score higher than pairs that are both rare.`,
  npmi: f => `(normalised pointwise mutual information) uses presence only and compares how often the pair is found together among the ${f} with how often it would be by chance: +1 always together, 0 independent, −1 never together. Unlike MI, it does not favour pairs just because both are common.`,
};

function pairStats(A) {
  if (A._pairs) return A._pairs;
  const n = A.n, vals = [];
  let best = -1, bi = 0, bj = 0;
  const step = Math.max(1, Math.floor((n * n) / 400000));
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const v = A.sim[i * n + j];
    if (v > best) { best = v; bi = i; bj = j; }
    if ((i * n + j) % step === 0) vals.push(v);
  }
  vals.sort((x, y) => x - y);
  const zero = vals.filter(v => v <= 0).length / (vals.length || 1);
  let belowN = 0, pairsN = 0;
  if (A.signed) for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 400))) for (let j = i + 1; j < n; j++) {
    pairsN++; if (A.sim[i * n + j] < 0 && !tooRare(A, i, j)) belowN++;
  }
  const below = belowN / (pairsN || 1);
  A._pairs = { median: vals[Math.floor(vals.length / 2)] || 0, zero, below, best, bi, bj };
  return A._pairs;
}

function renderOverview(ctx) {
  const el = $("view-overview"), A = ctx.A;
  if (!A) return needData(el);
  const { namer, S, C } = ctx;
  const list = comms(A);
  const rows = A.ids.map((id, i) => i).sort((a, b) => A.totals[b] - A.totals[a]).slice(0, 10);
  const feats = A.featIds.map((f, i) => i).sort((a, b) => A.featTotals[b] - A.featTotals[a]).slice(0, 10);
  const sumAll = A.totals.reduce((a, b) => a + b, 0);
  const cells = A.rowFeat.reduce((a, m) => a + m.size, 0);
  const density = cells / Math.max(1, A.n * A.featIds.length);
  const cats = [...S.cats].map(c => C.categories.get(c)?.label).join(", ");
  const unit = S.weight === "artworks" ? "artworks" : "artwork components";
  const rowsAll = A.entity === "unit" ? A.table.units.length : A.table.concepts.length;
  const dropped = rowsAll - A.n;
  const ps = pairStats(A);
  const degAvg = (2 * A.edges.length) / Math.max(1, A.n);
  const big = list.slice(1).filter(g => g.members.length >= 3).length;
  const R = rowWord(A), F = featWord(A), r1 = rowWord(A, false);
  const link = (tab, text) => `<a href="#" class="go" data-goto="${tab}">${text} →</a>`;
  const step = (n, title, body, result, go) => `<li class="step"><span class="num">${n}</span>
      <div><h3>${title}</h3><p>${body}</p><p class="res">${result}</p><p class="gol">${go}</p></div></li>`;

  const linkText = A.method === "knn"
    ? `Each ${r1} is linked to the <b>${A.k}</b> ${R} most similar to it (a link stays if either end chooses it). Every ${r1} that shares anything with others gets links, however weak its best matches are.`
    : `Every pair with similarity of at least <b>${A.scale(A.threshold)}</b> is linked. ${R[0].toUpperCase() + R.slice(1)} with no pair above the threshold stay unlinked rather than being forced into the network.`;

  el.innerHTML = `
    <div class="prose">
      <p class="lead">This page builds a network from what Pompeian wall paintings depict and where. The network is the end of a chain of choices, set in the bar above. Each step below describes what the current settings did; follow the links to look at the intermediate results.</p>
    </div>
    <ol class="steps">
      ${step(1, "Select the data",
        `P-LOD records which ${unit} depict which concepts and the unit in which each painted surface sits. Selected subjects: <b>${esc(cats)}</b>. Counts are summed up to the <b>${levelWord(A.level, false)}</b> level.`,
        `${fmt(A.table.units.length)} ${levelWord(A.level, true)} and ${fmt(A.table.concepts.length)} concepts, ${fmt(sumAll)} ${unit}.${dropped ? ` ${fmt(dropped)} ${R} with a total below ${S.min} are left out.` : ""}`,
        link("about", "Data and the SPARQL query"))}
      ${step(2, "Describe each " + r1,
        `Each ${r1} becomes a profile: its counts of ${F}. Together they form a table of ${R} × ${F}.`,
        `${fmt(A.n)} × ${fmt(A.featIds.length)} table; ${(100 * density).toFixed(1)}% of cells are non-zero, so most ${R} share little with most others.`,
        link("counts", "See the counts"))}
      ${step(3, "Compare every pair",
        `<b>${esc(A.measureLabel[0].toUpperCase() + A.measureLabel.slice(1))}</b> similarity ${MEASURE_TEXT[A.measure](F)}`,
        `${fmt(A.n * (A.n - 1) / 2)} pairs. Median ${A.scale(ps.median)}; ${A.signed ? `${(100 * ps.below).toFixed(0)}% of pairs are found together clearly less often than chance (at least one co-occurrence expected)` : `${(100 * ps.zero).toFixed(0)}% of pairs share nothing`}. Most similar: ${esc(namer.short(A.entity, A.ids[ps.bi]))} and ${esc(namer.short(A.entity, A.ids[ps.bj]))} (${A.scale(ps.best)}).`,
        link("matrix", "See the similarity matrix"))}
      ${step(4, "Decide what counts as a link",
        `${linkText} This is the most consequential choice: it turns a continuous matrix into a yes/no network.${A.signed ? " Only positive values (found together more often than chance) can become links; avoidance stays visible in the matrix and in each item's details." : ""}`,
        `${fmt(A.edges.length)} links, ${degAvg.toFixed(1)} per ${r1} on average; ${fmt(A.nComponents - A.isolates)} connected group${A.nComponents - A.isolates === 1 ? "" : "s"}${A.isolates ? `, ${fmt(A.isolates)} unlinked` : ""}.`,
        link("network", "See the network"))}
      ${step(5, "Find communities",
        `Louvain community detection groups ${R} that are more densely linked to each other than to the rest, at resolution ${A.resolution.toFixed(1)} (higher gives more, smaller groups). Modularity Q measures how much denser within groups than chance: around 0.3 and above suggests real structure.`,
        `${A.nComm} communities, ${big} with three or more members; Q = ${A.modularity.toFixed(2)}.`,
        `${link("communities", "What characterises each community")} &nbsp; ${link("map", "Where they are")}`)}
      ${step(6, "Check how much depends on the choices",
        `The same data, compared with other measures and link rules, can group differently. Agreement between the results is the test of whether a community reflects the data or the settings.`,
        `Compares 20 configurations of the current selection.`,
        link("robustness", "Compare configurations"))}
    </ol>
    <div class="cols" style="margin-top:22px">
      <div><h3>Largest ${R}</h3><table class="t"><thead><tr><th></th><th>${esc(r1)}</th><th class="r">total</th></tr></thead><tbody>
        ${rows.map(i => `<tr class="click" data-focus="${esc(A.ids[i])}"><td><i class="sw" style="display:inline-block;background:${commColor(A.labels[i])}"></i></td><td>${ext(A.ids[i], namer.long(A.entity, A.ids[i]))}</td><td class="r">${fmt(A.totals[i])}</td></tr>`).join("")}
      </tbody></table></div>
      <div><h3>Most frequent ${F}</h3><table class="t"><thead><tr><th>${esc(featWord(A, false))}</th><th class="r">total</th></tr></thead><tbody>
        ${feats.map(f => `<tr><td>${ext(A.featIds[f], namer.long(A.featEntity, A.featIds[f]))}</td><td class="r">${fmt(A.featTotals[f])}</td></tr>`).join("")}
      </tbody></table></div>
      <div><h3>Communities</h3><table class="t"><thead><tr><th></th><th title="Frequent and over-represented relative to all">characterised by</th><th class="r">size</th></tr></thead><tbody>
        ${list.slice(1).map(g => `<tr class="click" data-goto="communities"><td><i class="sw" style="display:inline-block;background:${commColor(g.c)}"></i> ${g.c}</td><td>${esc(commDesc(A, g, 4))}</td><td class="r">${g.members.length}</td></tr>`).join("")}
      </tbody></table></div>
    </div>`;
}

// ------------------------------------------------------------------ heat image helper
// Draws an image of rows x cols cells (values via cell(r, c) -> [0..1] or -1 for empty)
// scaled into (x, y, w, h).
function heatImage(ctx2d, rows, cols, cell, x, y, w, h, colour = null) {
  const img = new ImageData(cols, rows);
  const d = img.data;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const t = cell(r, c), p = 4 * (r * cols + c);
    if (colour) { const rgb = colour(t); d[p] = rgb[0]; d[p + 1] = rgb[1]; d[p + 2] = rgb[2]; d[p + 3] = 255; continue; }
    if (t < 0) { d[p] = 250; d[p + 1] = 250; d[p + 2] = 248; d[p + 3] = 255; continue; }
    const rgb = SEQ_LUT[Math.min(255, Math.max(0, Math.round(t * 255)))];
    d[p] = rgb[0]; d[p + 1] = rgb[1]; d[p + 2] = rgb[2]; d[p + 3] = 255;
  }
  const off = document.createElement("canvas");
  off.width = cols; off.height = rows;
  off.getContext("2d").putImageData(img, 0, 0);
  ctx2d.imageSmoothingEnabled = w < cols || h < rows;
  ctx2d.drawImage(off, x, y, w, h);
}

function divergingHTML(lo, hi, label) {
  const stops = [-1, -.5, 0, .5, 1].map(t => divCss(t)).join(",");
  return `<span>${lo}</span><span class="bar-grad" style="background:linear-gradient(90deg,${stops})"></span><span>${hi}</span><span>${label} (0 at centre)</span>`;
}

function gradientHTML(lo, hi, label) {
  const stops = [0, .25, .5, .75, 1].map(t => seqCss(t)).join(",");
  return `<span>${lo}</span><span class="bar-grad" style="background:linear-gradient(90deg,${stops})"></span><span>${hi}</span><span>${label}</span>`;
}

function rowOrder(A, mode) {
  const idx = A.ids.map((_, i) => i);
  if (mode === "name") return idx.sort((a, b) => cx.namer.long(A.entity, A.ids[a]).localeCompare(cx.namer.long(A.entity, A.ids[b]), undefined, { numeric: true }));
  if (mode === "total") return idx.sort((a, b) => A.totals[b] - A.totals[a]);
  return idx.sort((a, b) => ((A.labels[a] || 1e9) - (A.labels[b] || 1e9)) || A.totals[b] - A.totals[a]);
}

// ------------------------------------------------------------------ counts
function renderCounts(ctx) {
  const A = ctx.A, canvas = $("countsCanvas");
  if (!A) { $("countsNote").textContent = "No data."; fitCanvas(canvas, 10, 10); return; }
  syncHl(A);
  const order = rowOrder(A, "community");
  const fOrder = A.featIds.map((_, i) => i).sort((a, b) => A.featTotals[b] - A.featTotals[a]);
  const fPos = new Int32Array(A.featIds.length);
  fOrder.forEach((f, p) => (fPos[f] = p));
  const nr = order.length, nc = fOrder.length;
  const { w } = stageSize(canvas.parentElement);
  const padL = 10, padT = 4;
  const cw = Math.max(0.6, Math.min(14, (w - padL - 2) / nc));
  const ch = Math.max(0.35, Math.min(14, 680 / nr));
  const W = Math.ceil(padL + cw * nc + 2), H = Math.ceil(padT + ch * nr + 2);
  const g = fitCanvas(canvas, W, H);
  let vmax = 1;
  for (const m of A.rowFeat) for (const v of m.values()) if (v > vmax) vmax = v;
  const lv = Math.log1p(vmax);
  // dense lookup
  const dense = new Float32Array(nr * nc).fill(-1);
  order.forEach((i, r) => { for (const [f, v] of A.rowFeat[i]) dense[r * nc + fPos[f]] = Math.log1p(v) / lv; });
  heatImage(g, nr, nc, (r, c) => dense[r * nc + c], padL, padT, cw * nc, ch * nr);
  order.forEach((i, r) => { g.fillStyle = commColor(A.labels[i]); g.fillRect(0, padT + r * ch, 6, Math.max(ch, 0.5)); });
  if (ctx.S.focus && A.idx.has(ctx.S.focus)) {
    const r = order.indexOf(A.idx.get(ctx.S.focus));
    g.strokeStyle = "#1d1d1b"; g.lineWidth = 1;
    g.strokeRect(padL - 0.5, padT + r * ch - 0.5, cw * nc + 1, Math.max(ch, 1) + 1);
  }
  $("countsNote").textContent = `${fmt(nr)} ${rowWord(A)} (rows, grouped by community) × ${fmt(nc)} ${featWord(A)} (columns, most frequent first). Log colour scale.`;
  $("countsScale").innerHTML = gradientHTML("1", fmt(vmax), "count (log)");
  canvas.onpointermove = ev => {
    const p = localPoint(canvas, ev);
    const r = Math.floor((p.y - padT) / ch), c = Math.floor((p.x - padL) / cw);
    if (r < 0 || r >= nr || c < 0 || c >= nc) return hideTip();
    const i = order[r], f = fOrder[c];
    showTip(ev, `<b>${esc(ctx.namer.long(A.entity, A.ids[i]))}</b><br>${esc(ctx.namer.long(A.featEntity, A.featIds[f]))}: <b>${fmt(A.rowFeat[i].get(f) || 0)}</b>`);
  };
  canvas.onpointerleave = hideTip;
  canvas.onclick = ev => {
    const p = localPoint(canvas, ev), r = Math.floor((p.y - padT) / ch);
    if (r >= 0 && r < nr) ctx.setFocus(A.ids[order[r]]);
  };
  $("countsSide").innerHTML = focusHTML(A) + legendHTML(A);
}

// ------------------------------------------------------------------ matrix
function renderMatrix(ctx) {
  const A = ctx.A, canvas = $("matrixCanvas");
  if (!A) { $("matrixNote").textContent = "No data."; fitCanvas(canvas, 10, 10); return; }
  syncHl(A);
  const order = rowOrder(A, matrixOrder), n = order.length;
  const avail = Math.min(canvas.parentElement.clientWidth, innerHeight - 290);
  const pad = 8;
  const cell = Math.max(0.25, Math.min(16, (Math.max(320, avail) - pad - 2) / n));
  const S = Math.ceil(pad + cell * n + 2);
  const g = fitCanvas(canvas, S, S);
  const { min, max } = A.stats, span = (max - min) || 1;
  if (A.signed) {
    // diverging: each side scaled to its own extent so both stay visible
    const neg = Math.min(min, -1e-9), pos = Math.max(max, 1e-9);
    const RARE = [247, 247, 245];
    heatImage(g, n, n, (r, c) => {
      if (r === c) return 1;
      const i = order[r], j = order[c], v = A.sim[i * A.n + j];
      if (v < 0 && tooRare(A, i, j)) return NaN;
      return v < 0 ? -v / neg : v / pos;
    }, pad, pad, cell * n, cell * n, t => (Number.isNaN(t) ? RARE : div(t)));
  } else {
    heatImage(g, n, n, (r, c) => (r === c ? 1 : (A.sim[order[r] * A.n + order[c]] - min) / span), pad, pad, cell * n, cell * n);
  }
  // community strips and boundaries
  order.forEach((i, r) => {
    g.fillStyle = commColor(A.labels[i]);
    g.fillRect(0, pad + r * cell, pad - 2, Math.max(cell, 0.5));
    g.fillRect(pad + r * cell, 0, Math.max(cell, 0.5), pad - 2);
  });
  if (matrixOrder === "community" && n <= 1500) {
    g.strokeStyle = "rgba(255,255,255,.9)"; g.lineWidth = 1;
    for (let r = 1; r < n; r++) if (A.labels[order[r]] !== A.labels[order[r - 1]]) {
      const p = pad + r * cell;
      g.beginPath(); g.moveTo(pad, p); g.lineTo(pad + cell * n, p); g.moveTo(p, pad); g.lineTo(p, pad + cell * n); g.stroke();
    }
  }
  if (ctx.S.focus && A.idx.has(ctx.S.focus)) {
    const r = order.indexOf(A.idx.get(ctx.S.focus));
    g.strokeStyle = "#1d1d1b"; g.lineWidth = 1;
    g.strokeRect(pad - 0.5, pad + r * cell - 0.5, cell * n + 1, Math.max(cell, 1) + 1);
    g.strokeRect(pad + r * cell - 0.5, pad - 0.5, Math.max(cell, 1) + 1, cell * n + 1);
  }
  const range = { brainerd_robinson: " (0–200)", mutual_information: " (bits, signed; diagonal is each row's entropy)", npmi: " (−1 to +1)" }[A.measure] || " (0–1)";
  $("matrixNote").textContent = `${fmt(n)} × ${fmt(n)} ${rowWord(A)} · ${A.measureLabel}${range}`;
  $("matrixScale").innerHTML = A.signed
    ? divergingHTML(A.scale(min), A.scale(max), `${A.measureLabel}: red below chance, blue above`) +
      `<span class="sw" style="background:#f7f7f5;border:1px solid var(--line)"></span><span>too rare to tell (expected together &lt; 1)</span>`
    : gradientHTML(A.scale(min), A.scale(max), A.measureLabel + " similarity");
  canvas.onpointermove = ev => {
    const p = localPoint(canvas, ev);
    const r = Math.floor((p.y - pad) / cell), c = Math.floor((p.x - pad) / cell);
    if (r < 0 || r >= n || c < 0 || c >= n) return hideTip();
    const a = order[r], b = order[c];
    const sig = A.signed && a !== b
      ? `<br><span class="mute">together in ${together(A, a, b)} of ${fmt(A.featIds.length)} ${featWord(A)}; ${expected(A, a, b).toFixed(1)} expected by chance${tooRare(A, a, b) ? " (too rare to tell)" : ""}</span>` : "";
    showTip(ev, `${esc(ctx.namer.long(A.entity, A.ids[a]))}<br>${esc(ctx.namer.long(A.entity, A.ids[b]))}<br><b>${A.scale(A.sim[a * A.n + b])}</b> <span class="mute">${esc(A.measureLabel)}</span>${sig}`);
  };
  canvas.onpointerleave = hideTip;
  canvas.onclick = ev => {
    const p = localPoint(canvas, ev), r = Math.floor((p.y - pad) / cell);
    if (r >= 0 && r < n) ctx.setFocus(A.ids[order[r]]);
  };
  $("matrixSide").innerHTML = focusHTML(A) + legendHTML(A);
}

// ------------------------------------------------------------------ network
const NET = { view: { k: 1, x: 0, y: 0 }, userMoved: false, layouts: new Map(), key: "", pos: null, progress: 0, wired: false, hover: -1, req: 0 };

function netWire(ctx) {
  if (NET.wired) return;
  NET.wired = true;
  const canvas = $("netCanvas");
  panZoom(canvas, NET.view, () => drawNet(), {
    onUser: () => (NET.userMoved = true),
    onMove: ev => {
      const A = cx.A; if (!A || !NET.pos) return;
      const i = hitNode(localPoint(canvas, ev));
      if (i !== NET.hover) { NET.hover = i; drawNet(); }
      if (i < 0) return hideTip();
      const g = comms(A)[A.labels[i]];
      showTip(ev, `<b>${esc(cx.namer.long(A.entity, A.ids[i]))}</b><br>${A.labels[i] ? "Community " + A.labels[i] : "Unlinked"} · total ${fmt(A.totals[i])} · ${A.degree[i]} links<br><span class="mute">${esc(topFeatures(A, i))}</span>`);
    },
    onLeave: () => { NET.hover = -1; hideTip(); drawNet(); },
    onClick: ev => {
      const A = cx.A; if (!A) return;
      const i = hitNode(localPoint(canvas, ev));
      cx.setFocus(i >= 0 ? A.ids[i] : null);
    },
  });
  $("netFit").onclick = () => { NET.userMoved = false; fitNet(); drawNet(); };
  $("netRelayout").onclick = () => { if (cx.A) { NET.layouts.delete(cx.A.netKey); NET.key = ""; renderNetwork(cx); } };
  $("netLabels").onchange = () => drawNet();
  $("netIsolates").onchange = () => { NET.userMoved = false; fitNet(); drawNet(); };
}

function topFeatures(A, i, k = 5) {
  return [...A.rowFeat[i]].sort((a, b) => b[1] - a[1]).slice(0, k).map(([f, v]) => `${cx.namer.short(A.featEntity, A.featIds[f])} ${v}`).join(", ");
}

function nodeRadius(A) {
  let m = 1;
  for (const t of A.totals) if (t > m) m = t;
  const base = A.n > 1500 ? 1.6 : A.n > 600 ? 2.2 : A.n > 200 ? 3 : 4;
  const span = A.n > 1500 ? 5 : A.n > 600 ? 7 : 10;
  return i => base + span * Math.sqrt(A.totals[i] / m);
}

function visibleNode(A, i) {
  return A.degree[i] > 0 || $("netIsolates").checked;
}

function fitNet() {
  const A = cx?.A, pos = NET.pos;
  if (!A || !pos) return;
  const canvas = $("netCanvas");
  const w = parseFloat(canvas.style.width), h = parseFloat(canvas.style.height);
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < A.n; i++) {
    if (!visibleNode(A, i)) continue;
    const x = pos[2 * i], y = pos[2 * i + 1];
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (!isFinite(x0)) return;
  const k = Math.min((w - 40) / Math.max(1e-6, x1 - x0), (h - 40) / Math.max(1e-6, y1 - y0));
  NET.view.k = k; NET.view.x = w / 2 - k * (x0 + x1) / 2; NET.view.y = h / 2 - k * (y0 + y1) / 2;
  NET.fitK = k;
}

function hitNode(p) {
  const A = cx.A, pos = NET.pos, v = NET.view;
  if (!pos) return -1;
  const rad = nodeRadius(A);
  let best = -1, bd = Infinity;
  for (let i = 0; i < A.n; i++) {
    if (!visibleNode(A, i)) continue;
    const dx = pos[2 * i] * v.k + v.x - p.x, dy = pos[2 * i + 1] * v.k + v.y - p.y;
    const d = Math.hypot(dx, dy);
    if (d < Math.max(6, rad(i) + 3) && d < bd) { bd = d; best = i; }
  }
  return best;
}

function drawNet() {
  const A = cx?.A, canvas = $("netCanvas");
  if (!A) return;
  const w = parseFloat(canvas.style.width), h = parseFloat(canvas.style.height);
  const g = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const pos = NET.pos;
  if (!pos) return;
  const v = NET.view, X = i => pos[2 * i] * v.k + v.x, Y = i => pos[2 * i + 1] * v.k + v.y;
  const focus = cx.S.focus && A.idx.has(cx.S.focus) ? A.idx.get(cx.S.focus) : -1;
  const near = new Set();
  if (focus >= 0) for (const [a, b] of A.edges) { if (a === focus) near.add(b); else if (b === focus) near.add(a); }
  const faded = i => (hl.size && !hl.has(A.labels[i])) || (focus >= 0 && i !== focus && !near.has(i));
  // edges
  const eAlpha = Math.max(0.06, Math.min(0.45, 260 / Math.max(1, A.edges.length) * 6));
  g.lineWidth = 0.7;
  g.strokeStyle = `rgba(110,110,105,${eAlpha})`;
  g.beginPath();
  for (const [a, b] of A.edges) {
    if (faded(a) && faded(b)) continue;
    if (focus >= 0 && (a === focus || b === focus)) continue;
    g.moveTo(X(a), Y(a)); g.lineTo(X(b), Y(b));
  }
  g.stroke();
  if (focus >= 0) {
    g.strokeStyle = "rgba(29,29,27,.75)"; g.lineWidth = 1.2; g.beginPath();
    for (const [a, b] of A.edges) if (a === focus || b === focus) { g.moveTo(X(a), Y(a)); g.lineTo(X(b), Y(b)); }
    g.stroke();
  }
  // nodes: faded first, then the rest, then focus/hover on top
  const rad = nodeRadius(A);
  const order = [];
  for (let i = 0; i < A.n; i++) if (visibleNode(A, i)) order.push(i);
  order.sort((a, b) => (faded(b) - faded(a)) || A.totals[a] - A.totals[b]);
  for (const i of order) {
    const x = X(i), y = Y(i);
    if (x < -20 || y < -20 || x > w + 20 || y > h + 20) continue;
    const f = faded(i);
    g.globalAlpha = f ? 0.18 : 1;
    g.beginPath(); g.arc(x, y, rad(i), 0, 2 * Math.PI);
    g.fillStyle = commColor(A.labels[i]); g.fill();
    g.lineWidth = 1; g.strokeStyle = "#fff"; g.stroke();
  }
  g.globalAlpha = 1;
  for (const i of [focus, NET.hover]) {
    if (i < 0) continue;
    g.beginPath(); g.arc(X(i), Y(i), rad(i) + 2.5, 0, 2 * Math.PI);
    g.lineWidth = 2; g.strokeStyle = "#1d1d1b"; g.stroke();
  }
  // labels with simple collision avoidance
  if ($("netLabels").checked) {
    const cand = order.filter(i => !faded(i)).sort((a, b) => (b === focus) - (a === focus) || near.has(b) - near.has(a) || A.totals[b] - A.totals[a]);
    const zoom = NET.fitK ? v.k / NET.fitK : 1;
    const budget = focus >= 0 ? near.size + 1 + 10 : Math.round(Math.min(cand.length, (A.n <= 120 ? A.n : 28) * zoom * zoom));
    const boxes = [];
    g.font = "11px system-ui, sans-serif"; g.textBaseline = "middle";
    let shown = 0;
    for (const i of cand) {
      if (shown >= budget) break;
      const x = X(i), y = Y(i);
      if (x < 0 || y < 0 || x > w || y > h) continue;
      const t = cx.namer.short(A.entity, A.ids[i]);
      const tw = g.measureText(t).width, bx = x + rad(i) + 3, by = y - 7;
      const box = [bx - 1, by, bx + tw + 1, by + 14];
      if (boxes.some(b => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) continue;
      boxes.push(box); shown++;
      g.lineWidth = 3; g.strokeStyle = "rgba(255,255,255,.9)"; g.strokeText(t, bx, y);
      g.fillStyle = i === focus ? "#000" : "#2b2b28"; g.fillText(t, bx, y);
    }
  }
  if (NET.progress < 1) {
    g.fillStyle = "rgba(29,29,27,.55)"; g.font = "12px system-ui, sans-serif";
    g.fillText(`Laying out… ${Math.round(NET.progress * 100)}%`, 10, h - 12);
  }
}

async function renderNetwork(ctx) {
  const A = ctx.A, canvas = $("netCanvas");
  netWire(ctx);
  if (!A) { fitCanvas(canvas, 10, 10); $("netSide").innerHTML = ""; $("netNote").textContent = "No data."; return; }
  syncHl(A);
  const { w, h } = stageSize(canvas.parentElement, 0.68, 820);
  const prevW = parseFloat(canvas.style.width) || 0;
  fitCanvas(canvas, w, h);
  $("netSide").innerHTML = focusHTML(A) + legendHTML(A);
  $("netNote").textContent = A.method === "knn"
    ? `${A.k} nearest neighbours per node · ${fmt(A.edges.length)} links`
    : `similarity ≥ ${A.scale(A.threshold)} · ${fmt(A.edges.length)} links · ${fmt(A.isolates)} unlinked`;
  if (NET.key === A.netKey) {
    if (prevW !== w && !NET.userMoved) fitNet();
    return drawNet();
  }
  NET.key = A.netKey;
  NET.userMoved = false;
  const cached = NET.layouts.get(A.netKey);
  if (cached) { NET.pos = cached; NET.progress = 1; fitNet(); return drawNet(); }
  NET.pos = null; NET.progress = 0;
  const req = ++NET.req, key = A.netKey;
  await ctx.call("layout", { n: A.n, edges: A.edges, labels: A.labels }, [], msg => {
    if (req !== NET.req || key !== cx.A?.netKey) return;
    NET.pos = msg.pos; NET.progress = msg.progress;
    if (msg.done) NET.layouts.set(key, msg.pos);
    if (NET.layouts.size > 10) NET.layouts.delete(NET.layouts.keys().next().value);
    if (cx.S.tab === "network") { if (!NET.userMoved) fitNet(); drawNet(); }
  });
}

// ------------------------------------------------------------------ communities
function renderCommunities(ctx) {
  const el = $("commCards"), A = ctx.A;
  if (!A) return needData(el);
  syncHl(A);
  const list = comms(A), { namer } = ctx;
  const card = g => {
    const shown = g.members.slice(0, 14);
    const tops = g.top.slice(0, 8), tmax = tops[0]?.[1] || 1;
    const dist = g.distinct.slice(0, 6);
    return `<div class="card">
      <h3><i class="sw" style="background:${commColor(g.c)}"></i>${g.c ? `Community ${g.c}` : "Unlinked"}
        <span class="note">${g.members.length} ${rowWord(A, g.members.length !== 1)} · total ${fmt(g.total)}</span></h3>
      <div class="members">${shown.map(i => ext(A.ids[i], namer.short(A.entity, A.ids[i]), namer.long(A.entity, A.ids[i]))).join(", ")}${g.members.length > shown.length ? ` <span class="mute">and ${g.members.length - shown.length} more</span>` : ""}</div>
      <p class="note" style="margin:0 0 4px">Most frequent ${featWord(A)}</p>
      <div class="bars">${tops.map(([f, v]) => `<span>${ext(A.featIds[f], namer.short(A.featEntity, A.featIds[f]), namer.long(A.featEntity, A.featIds[f]))}</span><span><i class="b" style="display:block;width:${(100 * v / tmax).toFixed(1)}%"></i></span><span class="v">${fmt(v)}</span>`).join("")}</div>
      ${dist.length ? `<p class="note" style="margin:8px 0 2px">Over-represented (share here ÷ share overall, count ≥ 3)</p>
      <div class="members">${dist.map(([f, v, l]) => `${ext(A.featIds[f], namer.short(A.featEntity, A.featIds[f]), namer.long(A.featEntity, A.featIds[f]))} <span class="mute">×${l.toFixed(1)}</span>`).join(", ")}</div>` : ""}
      ${g.c ? `<p class="note" style="margin:6px 0 0"><a href="#" data-hl="${g.c}" data-goto="network">Show in network</a> · <a href="#" data-hl="${g.c}" data-goto="map">Show on map</a></p>` : ""}
    </div>`;
  };
  const items = list.slice(1).map(card);
  if (list[0].members.length) items.push(card(list[0]));
  el.innerHTML = `<p class="note" style="grid-column:1/-1;margin:0">${A.nComm} communities of ${rowWord(A)} (Louvain, resolution ${A.resolution.toFixed(1)}, best of 12 seeded runs; modularity Q = ${A.modularity.toFixed(3)} at resolution 1).</p>` + items.join("");
}

// ------------------------------------------------------------------ map
const MAP = { view: { k: 1, x: 0, y: 0 }, wired: false, geom: null, paths: new Map(), bbox: null, userMoved: false, key: "", hover: null, lat0: 40.75 };

function project(lon, lat) {
  const R = 111320;
  return [(lon - 14.485) * R * Math.cos(MAP.lat0 * Math.PI / 180), -(lat - MAP.lat0) * R];
}
function pathFor(id) {
  if (MAP.paths.has(id)) return MAP.paths.get(id);
  const gj = MAP.geom.get(id);
  let p = null;
  if (gj && (gj.type === "Polygon" || gj.type === "MultiPolygon")) {
    p = new Path2D();
    const polys = gj.type === "Polygon" ? [gj.coordinates] : gj.coordinates;
    for (const poly of polys) for (const ring of poly) ring.forEach(([lon, lat], j) => { const [x, y] = project(lon, lat); j ? p.lineTo(x, y) : p.moveTo(x, y); });
  }
  MAP.paths.set(id, p);
  return p;
}

function mapValues(A) {
  // entity unit: community colour per unit. entity concept: counts of the
  // focused concept, or of a highlighted concept community, per unit.
  if (A.entity === "unit") return { mode: "community" };
  let members = null, what = "";
  if (cx.S.focus && A.idx.has(cx.S.focus)) { members = [A.idx.get(cx.S.focus)]; what = cx.namer.long("concept", cx.S.focus); }
  else {
    const cs = hl.size ? [...hl] : [1];
    members = [];
    A.labels.forEach((c, i) => { if (cs.includes(c)) members.push(i); });
    what = `community ${cs.join(", ")} (${members.length} concepts)`;
  }
  const vals = new Map();
  for (const i of members) for (const [f, v] of A.rowFeat[i]) vals.set(A.featIds[f], (vals.get(A.featIds[f]) || 0) + v);
  let max = 1;
  for (const v of vals.values()) if (v > max) max = v;
  return { mode: "choropleth", vals, max, what };
}

function drawMap() {
  const A = cx?.A, canvas = $("mapCanvas");
  if (!A || !MAP.geom) return;
  const w = parseFloat(canvas.style.width), h = parseFloat(canvas.style.height);
  const g = canvas.getContext("2d"), dpr = window.devicePixelRatio || 1;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const v = MAP.view;
  g.setTransform(dpr * v.k, 0, 0, dpr * v.k, dpr * v.x, dpr * v.y);
  // background: insulae
  g.fillStyle = "#f1f1ee"; g.strokeStyle = "#cfcfc8"; g.lineWidth = 0.8 / v.k;
  for (const [id, u] of cx.C.units) if (u.type === "insula") { const p = pathFor(id); if (p) { g.fill(p); g.stroke(p); } }
  const mv = MAP.values;
  const units = A.entity === "unit" ? A.ids : [...A.table.units];
  const focus = cx.S.focus;
  for (const id of units) {
    const p = pathFor(id);
    if (!p) continue;
    let fill;
    if (mv.mode === "community") {
      const i = A.idx.get(id), c = A.labels[i];
      fill = commColor(c);
      g.globalAlpha = (hl.size && !hl.has(c)) ? 0.15 : 1;
    } else {
      const val = mv.vals.get(id);
      if (!val) { g.globalAlpha = 1; fill = "#e9e9e4"; }
      else { fill = seqCss(0.15 + 0.85 * Math.log1p(val) / Math.log1p(mv.max)); g.globalAlpha = 1; }
    }
    g.fillStyle = fill; g.fill(p);
    g.strokeStyle = "rgba(255,255,255,.8)"; g.lineWidth = 0.6 / v.k; g.stroke(p);
  }
  g.globalAlpha = 1;
  for (const id of [focus, MAP.hover]) {
    const p = id && units.includes?.(id) ? pathFor(id) : null;
    if (p) { g.strokeStyle = "#1d1d1b"; g.lineWidth = 2 / v.k; g.stroke(p); }
  }
}

function fitMap() {
  const A = cx.A, canvas = $("mapCanvas");
  const w = parseFloat(canvas.style.width), h = parseFloat(canvas.style.height);
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const [id, u] of cx.C.units) {
    if (u.type !== "insula") continue;
    const gj = MAP.geom.get(id); if (!gj) continue;
    const polys = gj.type === "Polygon" ? [gj.coordinates] : gj.coordinates;
    for (const poly of polys) for (const [lon, lat] of poly[0]) {
      const [x, y] = project(lon, lat);
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  const k = Math.min((w - 30) / (x1 - x0), (h - 30) / (y1 - y0));
  MAP.view.k = k; MAP.view.x = w / 2 - k * (x0 + x1) / 2; MAP.view.y = h / 2 - k * (y0 + y1) / 2;
}

function mapHit(p) {
  const A = cx.A, v = MAP.view;
  const wx = (p.x - v.x) / v.k, wy = (p.y - v.y) / v.k;
  const g = MAP.hitCtx || (MAP.hitCtx = document.createElement("canvas").getContext("2d"));
  const units = A.entity === "unit" ? A.ids : A.table.units;
  for (const id of units) { const path = pathFor(id); if (path && g.isPointInPath(path, wx, wy)) return id; }
  return null;
}

async function renderMap(ctx) {
  const A = ctx.A, canvas = $("mapCanvas");
  if (!A) { fitCanvas(canvas, 10, 10); $("mapSide").innerHTML = ""; return; }
  syncHl(A);
  const { w, h } = stageSize(canvas.parentElement, 0.72, 820);
  fitCanvas(canvas, w, h);
  if (!MAP.geom) {
    $("mapNote").textContent = "Loading geometry…";
    MAP.geom = await loadGeometry();
    if (cx.S.tab !== "map") return;
  }
  if (!MAP.wired) {
    MAP.wired = true;
    panZoom(canvas, MAP.view, drawMap, {
      onUser: () => (MAP.userMoved = true),
      onMove: ev => {
        const id = mapHit(localPoint(canvas, ev));
        if (id !== MAP.hover) { MAP.hover = id; drawMap(); }
        if (!id) return hideTip();
        const A = cx.A;
        let extra = "";
        if (A.entity === "unit") { const i = A.idx.get(id); extra = `${A.labels[i] ? "Community " + A.labels[i] : "Unlinked"} · total ${fmt(A.totals[i])}<br><span class="mute">${esc(topFeatures(A, i))}</span>`; }
        else extra = `${esc(MAP.values.what)}: <b>${fmt(MAP.values.vals.get(id) || 0)}</b>`;
        showTip(ev, `<b>${esc(cx.namer.long("unit", id))}</b><br>${extra}`);
      },
      onLeave: () => { MAP.hover = null; hideTip(); drawMap(); },
      onClick: ev => { if (cx.A.entity === "unit") cx.setFocus(mapHit(localPoint(canvas, ev))); },
    });
    $("mapFit").onclick = () => { fitMap(); drawMap(); };
  }
  if (!MAP.userMoved) fitMap();
  MAP.values = mapValues(A);
  const units = A.entity === "unit" ? A.ids : A.table.units;
  const missing = units.filter(id => !pathFor(id)).length;
  const miss = missing ? ` · ${fmt(missing)} without geometry` : "";
  if (A.entity === "unit") {
    $("mapNote").textContent = `${fmt(units.length)} ${levelWord(A.level, true)} coloured by community${miss}. Grey outlines: insulae.`;
    $("mapScale").innerHTML = "";
    $("mapSide").innerHTML = focusHTML(A) + legendHTML(A);
  } else {
    $("mapNote").textContent = `Where ${MAP.values.what} is depicted, by ${levelWord(A.level, false)}${miss}.`;
    $("mapScale").innerHTML = gradientHTML("1", fmt(MAP.values.max), "count (log)");
    $("mapSide").innerHTML = `<div class="block"><p class="note">Mapping concepts: click a concept elsewhere to map it alone, or pick a community below to map its members together.</p></div>` + focusHTML(A) + legendHTML(A);
  }
  drawMap();
}

// ------------------------------------------------------------------ robustness
const ROB = { key: "", data: null };
async function renderRobustness(ctx) {
  const el = $("view-robustness"), A = ctx.A;
  if (!A) return needData(el);
  const ks = [4, 8, 12], measures = ["brainerd_robinson", "cosine", "jaccard", "mutual_information", "npmi"];
  const configs = [];
  for (const m of measures) for (const k of ks) configs.push({ measure: m, method: "knn", k });
  for (const m of measures) configs.push({ measure: m, method: "threshold", k: 0, threshold: null });
  const key = `${A.tableKey}|${A.entity}|${ctx.S.min}|${A.resolution}`;
  const short = { brainerd_robinson: "BR", cosine: "Cos", jaccard: "Jac", mutual_information: "MI", npmi: "NPMI" };
  const label = c => `${short[c.measure]} ${c.method === "knn" ? "k=" + c.k : "thr"}`;
  const isCurrent = c => c.measure === A.measure && c.method === A.method && (c.method === "threshold" ? ctx.S.t == null : c.k === A.k);
  if (ROB.key !== key) {
    el.innerHTML = `<div class="empty">Running ${configs.length} network configurations…</div>`;
    ROB.key = key; ROB.data = null;
    const res = await ctx.call("robustness", { tableKey: A.tableKey, entity: A.entity, minTotal: ctx.S.min, resolution: A.resolution, configs });
    if (ROB.key !== key) return;
    ROB.data = res;
    if (cx.S.tab !== "robustness") return;
  }
  if (!ROB.data) return;
  const { runs, ari } = ROB.data;
  const head = runs.map(r => `<th class="r" style="writing-mode:vertical-rl;transform:rotate(180deg);height:70px">${label(r.cfg)}</th>`).join("");
  const body = runs.map((r, a) => `<tr${isCurrent(r.cfg) ? ' class="sel"' : ""}><th>${label(r.cfg)}</th>${ari[a].map((v, b) =>
      `<td class="r" style="background:${seqCss(Math.max(0, v))};color:${v > .55 ? "#fff" : "#1d1d1b"}" title="${label(r.cfg)} vs ${label(runs[b].cfg)}">${v.toFixed(2)}</td>`).join("")}</tr>`).join("");
  const sum = runs.map(r => `<tr${isCurrent(r.cfg) ? ' class="sel"' : ""}><td>${label(r.cfg)}</td><td class="r">${fmt(r.edges)}</td><td class="r">${r.nComm}</td><td class="r">${r.modularity.toFixed(3)}</td><td class="r">${fmt(r.isolates)}</td></tr>`).join("");
  el.innerHTML = `<div class="prose"><p>How much do the communities depend on the choice of similarity measure and link rule?
    Each configuration below is run on the same data (${fmt(A.n)} ${rowWord(A)}, resolution ${A.resolution.toFixed(1)}).
    The table gives the adjusted Rand index (ARI) between their community partitions: 1 means identical, 0 means no more agreement than chance.
    Threshold runs use the automatic threshold (about 10 links per node). Unlinked nodes count as singletons. The highlighted row is the current setting.</p></div>
    <div class="cols" style="grid-template-columns:minmax(0,2fr) minmax(280px,1fr)">
      <div style="overflow:auto"><table class="t" style="width:auto"><thead><tr><th></th>${head}</tr></thead><tbody>${body}</tbody></table></div>
      <div><table class="t"><thead><tr><th>config</th><th class="r">links</th><th class="r">comm.</th><th class="r">Q</th><th class="r">unlinked</th></tr></thead><tbody>${sum}</tbody></table></div>
    </div>`;
}

// ------------------------------------------------------------------ about
function renderAbout(ctx) {
  const el = $("view-about"), A = ctx.A, info = ctx.C.info;
  el.innerHTML = `<div class="prose">
    <h2>Data</h2>
    <p>The data come from <a href="https://p-lod.org">Pompeii Linked Open Data</a> (P-LOD), which links the artworks recorded by the
      <a href="https://palp.art">Pompeii Artistic Landscape Project</a> to the spaces, properties, insulae and regions of the city and to a vocabulary of depicted concepts.
      A build step reduces the full graph (<a href="${esc(info.source)}">dump</a> of ${esc(info.source_date)}) to two small Turtle files:
      <a href="data/depictions.ttl">depictions.ttl</a> (concepts and their categories, the spatial hierarchy, and what is depicted where) and
      <a href="data/geometry.ttl">geometry.ttl</a> (GeoJSON outlines). This page loads them into <a href="https://github.com/oxigraph/oxigraph">Oxigraph</a>,
      a SPARQL engine compiled to WebAssembly, and queries them in your browser (${fmt(ctx.C.size)} triples, loaded in ${(ctx.C.loadMs / 1000).toFixed(1)} s).</p>
    <ul>
      <li><b>Subjects.</b> Concepts are grouped by their top-level ancestor in the P-LOD <code>:broader</code> hierarchy. A concept with no broader term is “Uncategorised”. Greek and Roman names of the same deity are merged under the Roman name (Zeus → Jupiter, Eros and Amor → Cupid, and so on).</li>
      <li><b>Count.</b> <i>Components</i> counts distinct artwork components depicting a concept; <i>Artworks</i> counts distinct artworks with at least one such component, so a painting with five birds counts once.</li>
      <li><b>Levels.</b> Depictions are attached to the unit that directly contains the painted wall or feature and summed upwards with <code>:spatially-within*</code>. A feature recorded directly in a property (not in one of its spaces) counts for the property, insula and region but not at the space level.</li>
    </ul>
    <h2>Method</h2>
    <ul>
      <li><b>Profiles.</b> When comparing spatial units, each unit is a vector of concept counts; when comparing concepts, each concept is a vector of counts across units at the chosen level. <i>Min. total</i> drops rows with fewer counts.</li>
      <li><b>Similarity.</b> <i>Brainerd–Robinson</i>: 200 − Σ|pᵢ − qᵢ| over percentage profiles (0–200). <i>Cosine</i>: angle between count vectors (0–1). <i>Jaccard</i>: shared ÷ combined features, presence only (0–1). <i>Mutual information</i>: MI in bits between two presence/absence patterns across all columns of the table (from the 2×2 table of joint presence). MI has no direction, so it is given the sign of the association: negative where the pair is found together less often than chance. <i>NPMI</i>: log(p₁₁ / p₁p₂) ÷ −log p₁₁, from −1 (never together) through 0 (independent) to +1 (always together). For the two signed measures the matrix uses a red–grey–blue scale, each item's details list what it is found with less often than chance, and only positive values can become links (community detection needs non-negative weights). A below-chance value is shown as such only when at least one co-occurrence would be expected by chance (a·b/N ≥ 1); for rarer pairs, never being found together is no evidence, and the matrix shows them pale grey. The values themselves are unchanged.</li>
      <li><b>Links.</b> <i>k nearest</i> links each node to its k most similar nodes (a link kept if either end chooses it). <i>Threshold</i> links every pair at or above a similarity value; <i>auto</i> picks the value that gives about 10 links per node on average; the slider stops at about 40 links per node. Nodes with no link at the threshold are shown as unlinked.</li>
      <li><b>Communities.</b> Louvain modularity optimisation on the weighted network, best of 12 seeded runs. Higher resolution gives more, smaller communities. Reported Q is standard modularity (resolution 1), so it can be compared across settings. Unlinked nodes are reported separately.</li>
      <li><b>Layout.</b> Force-directed (d3-force), computed in a background worker; positions carry no meaning beyond proximity.</li>
    </ul>
    ${A ? `<h2>Current query</h2><p class="note">The SPARQL that produced the current table (${fmt(A.table.units.length)} units × ${fmt(A.table.concepts.length)} concepts, ${A.table.ms.toFixed(0)} ms):</p><pre class="q">${esc(A.table.query)}</pre>` : ""}
    <h2>Build</h2>
    <p class="note">Data built ${esc(info.built)} from the P-LOD dump of ${esc(info.source_date)}: ${fmt(info.units.space)} spaces, ${fmt(info.units.property)} properties, ${fmt(info.units.insula)} insulae, ${fmt(info.units.region)} regions; ${fmt(info.concepts)} concepts; ${fmt(info.components)} depicting components.</p>
  </div>`;
}

// ------------------------------------------------------------------ registry
const R = { overview: renderOverview, counts: renderCounts, matrix: renderMatrix, network: renderNetwork,
            communities: renderCommunities, map: renderMap, robustness: renderRobustness, about: renderAbout };
export const VIEWS = {
  has: t => t in R,
  render(tab, ctx) { cx = ctx; hideTip(); Promise.resolve(R[tab](ctx)).catch(err => { console.error(err); }); },
  matrixOrder: () => matrixOrder,
  setMatrixOrder: v => { matrixOrder = v; },
};
