// PALP Network Explorer — state, settings bar, pipeline.
import { loadData, rollup } from "./data.js";
import { $, esc, fmt, makeNamer, hideTip, getDest, setDest } from "./ui.js";
import { VIEWS } from "./views.js";

const LEVEL_PLURAL = { space: ["space", "spaces"], property: ["property", "properties"], insula: ["insula", "insulae"], region: ["region", "regions"] };
const MEASURE_LABEL = { brainerd_robinson: "Brainerd–Robinson", cosine: "cosine", jaccard: "Jaccard", mutual_information: "mutual information", npmi: "NPMI" };
const DEFAULTS = { tab: "overview", level: "property", entity: "unit", cats: null, weight: "components", min: 1,
                   measure: "cosine", method: "knn", k: 8, t: null, res: 1, focus: null };

const S = { ...DEFAULTS };            // current settings
let C;                                // catalogue {info, categories, concepts, units}
let namer;
let A = null;                         // current analysis
let runId = 0;
const tables = new Map();             // tableKey -> table (main-thread copy)
const sentTables = new Set();

// ------------------------------------------------------------------ worker RPC
const worker = new Worker(new URL("./analysis-worker.js", import.meta.url), { type: "module" });
let msgId = 0;
const pending = new Map();
worker.onmessage = e => {
  const p = pending.get(e.data.id);
  if (!p) return;
  if (!e.data.ok) { pending.delete(e.data.id); p.reject(new Error(e.data.error)); return; }
  if (p.stream) { p.stream(e.data); if (e.data.done) pending.delete(e.data.id); }
  else { pending.delete(e.data.id); p.resolve(e.data); }
};
worker.onerror = e => setStatus(`Worker error: ${e.message}`, "err");
export function call(type, payload, transfer = [], stream = null) {
  const id = ++msgId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, stream });
    worker.postMessage({ id, type, ...payload }, transfer);
    if (stream) resolve(id);
  });
}

// ------------------------------------------------------------------ URL state
function readHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  const get = (k, f = x => x) => (h.has(k) && h.get(k) !== "" ? f(h.get(k)) : undefined);
  const v = {
    tab: get("tab"), level: get("level"), entity: get("entity"), weight: get("w"), measure: get("m"),
    method: get("method"), k: get("k", Number), t: get("t", Number), res: get("res", Number),
    min: get("min", Number), focus: get("focus"), cats: get("cats", s => s.split(",").filter(Boolean)),
  };
  for (const [k, x] of Object.entries(v)) if (x !== undefined && !(typeof x === "number" && isNaN(x))) S[k] = x;
}
function writeHash() {
  const h = new URLSearchParams();
  h.set("tab", S.tab); h.set("level", S.level); h.set("entity", S.entity);
  h.set("cats", [...S.cats].join(",")); h.set("w", S.weight); h.set("min", S.min);
  h.set("m", S.measure); h.set("method", S.method);
  if (S.method === "knn") h.set("k", S.k); else if (S.t != null) h.set("t", S.t.toFixed(4));
  h.set("res", S.res);
  if (S.focus) h.set("focus", S.focus);
  history.replaceState(null, "", "#" + h.toString());
}

// ------------------------------------------------------------------ status
function setStatus(msg, cls = "") {
  const el = $("status");
  el.className = "status " + cls;
  el.innerHTML = msg;
}

// ------------------------------------------------------------------ settings bar
function seg(id, key, onChange) {
  const el = $(id);
  el.addEventListener("click", ev => {
    const b = ev.target.closest("button[data-v]");
    if (!b || S[key] === b.dataset.v) return;
    S[key] = b.dataset.v;
    onChange(key);
  });
}
function syncBar() {
  for (const [id, key] of [["levelSeg", "level"], ["entitySeg", "entity"], ["weightSeg", "weight"], ["methodSeg", "method"], ["orderSeg", "order"]])
    for (const b of $(id).querySelectorAll("button")) b.classList.toggle("on", b.dataset.v === (key === "order" ? VIEWS.matrixOrder() : S[key]));
  for (const b of $("destSeg").querySelectorAll("button")) b.classList.toggle("on", b.dataset.v === getDest());
  $("measureSel").value = S.measure;
  $("minTotal").value = S.min;
  $("kRange").value = S.k; $("kOut").value = S.k;
  $("resRange").value = S.res; $("resOut").value = Number(S.res).toFixed(1);
  $("kWrap").hidden = S.method !== "knn";
  $("tWrap").hidden = S.method !== "threshold";
  const cats = [...S.cats].map(c => C.categories.get(c)?.label || c);
  $("catBtn").textContent = !cats.length ? "None selected" : cats.length <= 2 ? cats.join(", ") : `${cats.slice(0, 2).join(", ")} +${cats.length - 2}`;
  $("catBtn").title = cats.join(", ");
  for (const inp of $("catList").querySelectorAll("input")) inp.checked = S.cats.has(inp.value);
  for (const b of $("tabs").querySelectorAll("button[data-tab]")) b.classList.toggle("on", b.dataset.tab === S.tab);
}
function syncThreshold() {
  if (!A || A.threshold == null) return;
  const st = A.stats, r = $("tRange");
  r.min = st.floor.toFixed(4); r.max = Math.max(st.max, st.floor + 1e-3).toFixed(4);
  r.step = ((st.max - st.floor) / 400 || 0.001).toFixed(5);
  r.value = A.threshold;
  $("tOut").value = A.scale(A.threshold);
}

function buildBar() {
  // Categories popover, ordered by how much they contribute.
  const counts = C.info.category_components || {};
  const cats = [...C.categories.values()].sort((a, b) => (counts[b.id] || 0) - (counts[a.id] || 0));
  $("catList").innerHTML = cats.map(c => `<label><input type="checkbox" value="${esc(c.id)}"> ${esc(c.label)}
      <span class="n" title="artwork components">${fmt(counts[c.id] || 0)}</span></label>`).join("");
  $("catList").addEventListener("change", ev => {
    const v = ev.target.value;
    ev.target.checked ? S.cats.add(v) : S.cats.delete(v);
    settingsChanged("cats");
  });
  $("catPop").querySelector(".poprow").addEventListener("click", ev => {
    const p = ev.target.dataset.preset;
    if (!p) return;
    S.cats = new Set(p === "all" ? C.categories.keys() : p === "none" ? [] : C.info.default_categories);
    settingsChanged("cats");
  });
  $("catBtn").addEventListener("click", () => {
    const pop = $("catPop");
    pop.hidden = !pop.hidden;
    $("catBtn").setAttribute("aria-expanded", String(!pop.hidden));
  });
  document.addEventListener("click", ev => {
    if (!ev.target.closest(".pop")) { $("catPop").hidden = true; $("catBtn").setAttribute("aria-expanded", "false"); }
  });

  $("destSeg").addEventListener("click", ev => {
    const b = ev.target.closest("button[data-v]");
    if (!b || b.dataset.v === getDest()) return;
    setDest(b.dataset.v); syncBar(); render();
  });
  seg("levelSeg", "level", settingsChanged);
  seg("entitySeg", "entity", settingsChanged);
  seg("weightSeg", "weight", settingsChanged);
  seg("methodSeg", "method", settingsChanged);
  $("orderSeg").addEventListener("click", ev => {
    const b = ev.target.closest("button[data-v]");
    if (b) { VIEWS.setMatrixOrder(b.dataset.v); syncBar(); render(); }
  });
  $("measureSel").addEventListener("change", e => { S.measure = e.target.value; settingsChanged("measure"); });
  $("minTotal").addEventListener("change", e => { S.min = Math.max(1, Math.round(+e.target.value || 1)); settingsChanged("min"); });

  // Sliders: update the readout while dragging, recompute on release / pause.
  const debounced = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const kGo = debounced(() => settingsChanged("k"), 180);
  $("kRange").addEventListener("input", e => { S.k = +e.target.value; $("kOut").value = S.k; kGo(); });
  const tGo = debounced(() => settingsChanged("t"), 220);
  $("tRange").addEventListener("input", e => { S.t = +e.target.value; $("tOut").value = A ? A.scale(S.t) : S.t; tGo(); });
  $("tAuto").addEventListener("click", () => { S.t = null; settingsChanged("t"); });
  const rGo = debounced(() => settingsChanged("res"), 180);
  $("resRange").addEventListener("input", e => { S.res = +e.target.value; $("resOut").value = S.res.toFixed(1); rGo(); });

  $("tabs").addEventListener("click", ev => {
    const b = ev.target.closest("button[data-tab]");
    if (!b) return;
    S.tab = b.dataset.tab; hideTip(); syncBar(); writeHash(); render();
  });
  $("findInput").addEventListener("change", ev => {
    const v = ev.target.value.trim();
    if (!A || !v) return;
    const i = A.ids.findIndex((id, j) => A.findLabels[j] === v || id === v);
    if (i >= 0) { setFocus(A.ids[i]); ev.target.value = ""; }
  });
}

// Settings that invalidate the threshold or the focus.
function settingsChanged(key) {
  if (["level", "entity", "cats", "weight", "min", "measure", "method"].includes(key)) S.t = null;
  if (["entity", "level"].includes(key)) S.focus = null;
  syncBar(); writeHash(); update();
}

// ------------------------------------------------------------------ pipeline
async function update() {
  const my = ++runId;
  const cats = [...S.cats].sort();
  const tableKey = `${S.level}|${cats.join(",")}|${S.weight}`;
  try {
    setStatus("Querying…", "busy");
    await new Promise(r => setTimeout(r, 0));
    let table = tables.get(tableKey);
    if (!table) {
      const t0 = performance.now();
      table = rollup(S.level, cats, S.weight);
      table.ms = performance.now() - t0;
      tables.set(tableKey, table);
    }
    if (my !== runId) return;
    if (!table.units.length) { A = null; setStatus("No depictions for this selection."); render(); return; }
    if (!sentTables.has(tableKey)) {
      await call("table", { key: tableKey, table: { units: table.units, concepts: table.concepts, cells: table.cells } });
      sentTables.add(tableKey);
    }
    setStatus("Computing similarity and communities…", "busy");
    const res = await call("analyse", { tableKey, entity: S.entity, measure: S.measure, minTotal: S.min,
                                        method: S.method, k: S.k, threshold: S.t, resolution: S.res });
    if (my !== runId) return;
    A = deriveAnalysis(table, tableKey, res);
    if (S.focus && !A.idx.has(S.focus)) S.focus = null;
    syncThreshold();
    setStatus(`${fmt(A.n)} ${A.entity === "unit" ? LEVEL_PLURAL[S.level][A.n === 1 ? 0 : 1] : A.n === 1 ? "concept" : "concepts"} · ${fmt(A.edges.length)} links · ${A.nComm} communities · Q ${A.modularity.toFixed(2)}`);
    $("findList").innerHTML = A.findLabels.map(l => `<option value="${esc(l)}">`).join("");
    writeHash();
    render();
  } catch (err) {
    console.error(err);
    if (my === runId) setStatus(`Error: ${esc(err.message)}`, "err");
  }
}

function deriveAnalysis(table, tableKey, res) {
  const entity = S.entity;
  const rowIds = entity === "unit" ? table.units : table.concepts;
  const featIds = entity === "unit" ? table.concepts : table.units;
  const ids = Array.from(res.index, i => rowIds[i]);
  const n = ids.length;
  const orig2row = new Int32Array(rowIds.length).fill(-1);
  res.index.forEach((o, r) => (orig2row[o] = r));
  const rowFeat = Array.from({ length: n }, () => new Map());
  const totals = new Float64Array(n), featTotals = new Float64Array(featIds.length);
  const cells = table.cells;
  for (let i = 0; i < cells.length; i += 3) {
    const o = entity === "unit" ? cells[i] : cells[i + 1];
    const f = entity === "unit" ? cells[i + 1] : cells[i];
    const r = orig2row[o];
    if (r < 0) continue;
    rowFeat[r].set(f, cells[i + 2]);
    totals[r] += cells[i + 2];
    featTotals[f] += cells[i + 2];
  }
  const isBR = S.measure === "brainerd_robinson";
  const degree = new Int32Array(n);
  for (const [i, j] of res.edges) { degree[i]++; degree[j]++; }
  const out = {
    key: `${tableKey}|${entity}|${S.measure}|${S.min}`, netKey: "", tableKey, table, entity, level: S.level,
    featEntity: entity === "unit" ? "concept" : "unit",
    ids, idx: new Map(ids.map((id, i) => [id, i])), n, sim: res.sim, stats: res.stats, edges: res.edges,
    labels: res.labels, nComm: res.nComm, modularity: res.modularity, isolates: res.isolates,
    nComponents: res.nComponents, degree, totals, featIds, featTotals, rowFeat,
    measure: S.measure, method: S.method, k: S.k, resolution: S.res,
    threshold: res.threshold,
    scale: v => (isBR ? (v * 200).toFixed(1) : (+v).toFixed(3)),
    measureLabel: MEASURE_LABEL[S.measure],
    signed: S.measure === "mutual_information" || S.measure === "npmi",
  };
  out.netKey = `${out.key}|${S.method}|${S.k}|${out.threshold}|${S.res}`;
  out.findLabels = ids.map(id => namer.long(entity, id));
  return out;
}

// ------------------------------------------------------------------ focus & rendering
export function setFocus(id) {
  S.focus = id;
  writeHash();
  render();
}
function render() {
  for (const v of document.querySelectorAll(".view")) v.classList.toggle("on", v.id === "view-" + S.tab);
  const ctx = { S, C, A, namer, setFocus, call, settingsChanged, setState: (k, v) => { S[k] = v; settingsChanged(k); } };
  VIEWS.render(S.tab, ctx);
}
let resizeT;
addEventListener("resize", () => { clearTimeout(resizeT); resizeT = setTimeout(render, 150); });

// ------------------------------------------------------------------ start
(async function start() {
  setStatus("Loading SPARQL engine and data…", "busy");
  try {
    const t0 = performance.now();
    C = await loadData();
    C.loadMs = performance.now() - t0;
    namer = makeNamer(C);
    readHash();
    S.cats = new Set((S.cats || C.info.default_categories).filter(c => C.categories.has(c)));
    if (!VIEWS.has(S.tab)) S.tab = DEFAULTS.tab;
    const u = C.info.units;
    $("summary").textContent = `${fmt(C.concepts.size)} depicted concepts across ${fmt(u.space)} spaces, ${fmt(u.property)} properties and ${fmt(u.insula)} insulae of Pompeii · P-LOD data of ${C.info.source_date}`;
    buildBar();
    syncBar();
    await update();
  } catch (err) {
    console.error(err);
    setStatus(`Could not load: ${esc(err.message)}`, "err");
  }
})();
