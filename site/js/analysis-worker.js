// Analysis worker: similarity matrices, networks, communities, layout, agreement.
// Runs off the main thread so the interface stays responsive at the space level.
import {
  forceSimulation, forceLink, forceManyBody, forceX, forceY,
} from "https://cdn.jsdelivr.net/npm/d3-force@3/+esm";

// ------------------------------------------------------------------ caches
const tables = new Map();      // tableKey -> {rows: {entity: sparse rows}}
const matrices = new Map();    // tableKey|entity|measure -> {n, sim: Float32Array, stats}
let layoutToken = 0;

// ------------------------------------------------------------------ sparse rows
// A table is {units, concepts, cells: Int32Array [u, c, count, u, c, count, ...]}.
// For entity "unit" rows are units and features are concepts; for "concept" the reverse.
function sparseRows(table, entity, minTotal) {
  const nU = table.units.length, nC = table.concepts.length;
  const nR = entity === "unit" ? nU : nC;
  const lists = Array.from({ length: nR }, () => []);
  const cells = table.cells;
  for (let i = 0; i < cells.length; i += 3) {
    const r = entity === "unit" ? cells[i] : cells[i + 1];
    const f = entity === "unit" ? cells[i + 1] : cells[i];
    lists[r].push(f, cells[i + 2]);
  }
  // Keep rows whose total reaches minTotal. `index` maps kept row -> original index.
  const index = [];
  for (let r = 0; r < nR; r++) {
    let t = 0;
    for (let j = 1; j < lists[r].length; j += 2) t += lists[r][j];
    if (t > 0 && t >= minTotal) index.push(r);
  }
  const rows = index.map(r => {
    const l = lists[r], k = l.length / 2;
    const f = new Int32Array(k), v = new Float64Array(k);
    for (let j = 0; j < k; j++) { f[j] = l[2 * j]; v[j] = l[2 * j + 1]; }
    return { f, v };
  });
  return { index, rows, nFeatures: entity === "unit" ? nC : nU };
}

// ------------------------------------------------------------------ similarity
// All measures are computed sparsely through an inverted index (feature -> rows),
// so cost scales with co-occurrences rather than n^2 x features.
// Values are stored on a 0..1 scale except: Brainerd-Robinson is BR/200; the two
// information measures are signed.
//
// Mutual information (MI) and normalised pointwise mutual information (NPMI) treat
// each row as a presence/absence variable observed over all N features (columns),
// from the 2x2 table of joint presence (n11 shared, a and b present in each).
//   MI   - in bits; its size counts shared absences as well as presences. MI has
//          no direction, so it is given the sign of the association: negative
//          where the pair co-occurs less often than chance (n11 < a*b/N).
//          Diagonal = entropy of the row's presence pattern.
//   NPMI - log(p11 / (pa*pb)) / -log(p11), from -1 (never together) through 0
//          (independent) to +1 (always together). Diagonal = 1.
// Only positive values can become links (Louvain needs non-negative weights).
function similarity(sr, measure) {
  const n = sr.rows.length, N = sr.nFeatures;
  const sim = new Float32Array(n * n);
  const byFeature = Array.from({ length: sr.nFeatures }, () => []);
  const sum = new Float64Array(n), norm = new Float64Array(n), size = new Float64Array(n);
  sr.rows.forEach((row, i) => {
    let s = 0, q = 0;
    for (let j = 0; j < row.f.length; j++) { s += row.v[j]; q += row.v[j] * row.v[j]; }
    sum[i] = s; norm[i] = Math.sqrt(q); size[i] = row.f.length;
    for (let j = 0; j < row.f.length; j++) byFeature[row.f[j]].push(i, row.v[j]);
  });
  for (const list of byFeature) {
    const m = list.length / 2;
    for (let a = 0; a < m; a++) {
      const i = list[2 * a], vi = list[2 * a + 1];
      for (let b = a; b < m; b++) {
        const j = list[2 * b], vj = list[2 * b + 1];
        let x;
        if (measure === "cosine") x = vi * vj;
        else if (measure === "brainerd_robinson") x = Math.min(vi / sum[i], vj / sum[j]);
        else x = 1;                                   // jaccard, MI, NPMI: shared features
        sim[i * n + j] += x;
        if (i !== j) sim[j * n + i] += x;
      }
    }
  }
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      const acc = sim[i * n + j];
      let s;
      if (measure === "cosine") s = acc / (norm[i] * norm[j]);
      else if (measure === "brainerd_robinson") s = acc;      // sum of min proportions = BR/200
      else if (measure === "mutual_information") s = i === j ? entropy(size[i], N) : signedMI(acc, size[i], size[j], N);
      else if (measure === "npmi") s = i === j ? 1 : npmi(acc, size[i], size[j], N);
      else s = acc / (size[i] + size[j] - acc);
      if (!isFinite(s)) s = 0;
      sim[i * n + j] = s; sim[j * n + i] = s;
    }
  }
  return sim;
}

const xlogx = (c, N) => (c > 0 ? (c / N) * Math.log2(c / N) : 0);
function entropy(a, N) { return -(xlogx(a, N) + xlogx(N - a, N)); }
function signedMI(n11, a, b, N) {
  const cells = [[n11, a, b], [a - n11, a, N - b], [b - n11, N - a, b], [N - a - b + n11, N - a, N - b]];
  let mi = 0;
  for (const [c, r, k] of cells) if (c > 0) mi += (c / N) * Math.log2((c * N) / (r * k));
  mi = Math.max(0, mi);
  const d = n11 * N - a * b;
  return d > 0 ? mi : d < 0 ? -mi : 0;
}
function npmi(n11, a, b, N) {
  if (n11 === 0) return -1;
  if (n11 === N) return 1;
  const p11 = n11 / N;
  return Math.log(p11 / ((a / N) * (b / N))) / -Math.log(p11);
}

function matrixStats(sim, n) {
  // Off-diagonal extent and two reference thresholds:
  //   auto  - gives about 10 links per node on average (5n edges)
  //   floor - lowest allowed, keeping at most 40 links per node on average
  let min = Infinity, max = -Infinity;
  const vals = new Float32Array(n * (n - 1) / 2);
  let p = 0;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const s = sim[i * n + j];
    vals[p++] = s; if (s < min) min = s; if (s > max) max = s;
  }
  vals.sort();
  const at = m => (vals.length ? vals[Math.max(0, vals.length - Math.min(vals.length, m))] : 0);
  const floor = Math.max(at(40 * n), 1e-6);
  const auto = Math.max(at(5 * n), floor);
  if (!isFinite(min)) { min = 0; max = 1; }
  return { min, max, auto, floor };
}

// ------------------------------------------------------------------ graphs
function knnEdges(sim, n, k) {
  const keep = new Map();
  for (let i = 0; i < n; i++) {
    const cand = [];
    for (let j = 0; j < n; j++) if (j !== i && sim[i * n + j] > 0) cand.push(j);
    cand.sort((a, b) => sim[i * n + b] - sim[i * n + a] || a - b);
    for (let t = 0; t < Math.min(k, cand.length); t++) {
      const j = cand[t], a = Math.min(i, j), b = Math.max(i, j);
      keep.set(a * n + b, sim[i * n + j]);
    }
  }
  const edges = [];
  for (const [key, w] of keep) edges.push([Math.floor(key / n), key % n, w]);
  return edges;
}

function thresholdEdges(sim, n, t) {
  const edges = [];
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) if (sim[i * n + j] >= t && sim[i * n + j] > 0) edges.push([i, j, sim[i * n + j]]);
  return edges;
}

// ------------------------------------------------------------------ Louvain
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// adjacency: array of Map(neighbour -> weight); self-loop weight counts twice in degree.
function adjacency(n, edges) {
  const adj = Array.from({ length: n }, () => new Map());
  for (const [i, j, w] of edges) {
    if (i === j) adj[i].set(i, (adj[i].get(i) || 0) + 2 * w);
    else { adj[i].set(j, (adj[i].get(j) || 0) + w); adj[j].set(i, (adj[j].get(i) || 0) + w); }
  }
  return adj;
}

function louvainOnce(n, edges, gamma, rng) {
  let adj = adjacency(n, edges);
  let member = Array.from({ length: n }, (_, i) => i);     // original node -> current node
  for (let level = 0; level < 20; level++) {
    const N = adj.length;
    const k = adj.map(m => { let s = 0; for (const w of m.values()) s += w; return s; });
    const m2 = k.reduce((a, b) => a + b, 0);
    if (m2 === 0) break;
    const comm = Array.from({ length: N }, (_, i) => i);
    const tot = k.slice();
    const order = Array.from({ length: N }, (_, i) => i);
    for (let i = N - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    let movedAny = false, moved = true, passes = 0;
    while (moved && passes++ < 50) {
      moved = false;
      for (const i of order) {
        const ci = comm[i];
        const wTo = new Map();
        for (const [j, w] of adj[i]) if (j !== i) wTo.set(comm[j], (wTo.get(comm[j]) || 0) + w);
        tot[ci] -= k[i];
        let best = ci, bestGain = (wTo.get(ci) || 0) - gamma * tot[ci] * k[i] / m2;
        for (const [c, w] of wTo) {
          const g = w - gamma * tot[c] * k[i] / m2;
          if (g > bestGain + 1e-12) { bestGain = g; best = c; }
        }
        tot[best] += k[i];
        if (best !== ci) { comm[i] = best; moved = true; movedAny = true; }
      }
    }
    if (!movedAny) break;
    const ids = new Map();
    for (const c of comm) if (!ids.has(c)) ids.set(c, ids.size);
    const newAdj = Array.from({ length: ids.size }, () => new Map());
    for (let i = 0; i < N; i++) {
      const a = ids.get(comm[i]);
      for (const [j, w] of adj[i]) { const b = ids.get(comm[j]); newAdj[a].set(b, (newAdj[a].get(b) || 0) + w); }
    }
    member = member.map(x => ids.get(comm[x]));
    adj = newAdj;
  }
  return member;
}

function modularity(n, edges, labels, gamma) {
  let m = 0;
  const tot = new Map(), inside = new Map();
  for (const [i, j, w] of edges) {
    m += w;
    tot.set(labels[i], (tot.get(labels[i]) || 0) + w);
    tot.set(labels[j], (tot.get(labels[j]) || 0) + w);
    if (labels[i] === labels[j]) inside.set(labels[i], (inside.get(labels[i]) || 0) + w);
  }
  if (m === 0) return 0;
  let q = 0;
  for (const [c, t] of tot) q += (inside.get(c) || 0) / m - gamma * (t / (2 * m)) ** 2;
  return q;
}

// Best of several seeded runs; communities numbered 1.. by size; isolates -> 0.
function communities(n, edges, gamma, seeds = 12) {
  let best = null, bestQ = -Infinity;
  for (let s = 0; s < seeds; s++) {
    const lab = louvainOnce(n, edges, gamma, mulberry32(1000 + s));
    const q = modularity(n, edges, lab, gamma);
    if (q > bestQ + 1e-12) { bestQ = q; best = lab; }
  }
  const deg = new Int32Array(n);
  for (const [i, j] of edges) { deg[i]++; deg[j]++; }
  const groups = new Map();
  for (let i = 0; i < n; i++) {
    if (!deg[i]) continue;
    if (!groups.has(best[i])) groups.set(best[i], []);
    groups.get(best[i]).push(i);
  }
  const ordered = [...groups.values()].sort((a, b) => b.length - a.length || a[0] - b[0]);
  const labels = new Int32Array(n);
  ordered.forEach((members, c) => members.forEach(i => (labels[i] = c + 1)));
  // Report standard modularity (resolution 1) so values are comparable across settings.
  return { labels, k: ordered.length, modularity: modularity(n, edges, best, 1), isolates: n - deg.reduce((a, d) => a + (d > 0), 0) };
}

function components(n, edges) {
  const p = Int32Array.from({ length: n }, (_, i) => i);
  const find = x => { while (p[x] !== x) { p[x] = p[p[x]]; x = p[x]; } return x; };
  for (const [i, j] of edges) p[find(i)] = find(j);
  const roots = new Set();
  for (let i = 0; i < n; i++) roots.add(find(i));
  return roots.size;
}

function ari(a, b) {
  const n = a.length, table = new Map(), ra = new Map(), rb = new Map();
  for (let i = 0; i < n; i++) {
    const key = a[i] + "," + b[i];
    table.set(key, (table.get(key) || 0) + 1);
    ra.set(a[i], (ra.get(a[i]) || 0) + 1);
    rb.set(b[i], (rb.get(b[i]) || 0) + 1);
  }
  const c2 = x => x * (x - 1) / 2;
  let idx = 0, sa = 0, sb = 0;
  for (const v of table.values()) idx += c2(v);
  for (const v of ra.values()) sa += c2(v);
  for (const v of rb.values()) sb += c2(v);
  const exp = sa * sb / c2(n), mx = (sa + sb) / 2;
  return mx === exp ? 1 : (idx - exp) / (mx - exp);
}

// Isolates (label 0) are each their own cluster for agreement purposes.
const asPartition = labels => Array.from(labels, (c, i) => (c === 0 ? -1 - i : c));

// ------------------------------------------------------------------ helpers
function getMatrix(tableKey, entity, measure, minTotal) {
  const key = `${tableKey}|${entity}|${measure}|${minTotal}`;
  if (!matrices.has(key)) {
    const t = tables.get(tableKey);
    const sr = sparseRows(t, entity, minTotal);
    const n = sr.rows.length;
    const sim = similarity(sr, measure);
    matrices.set(key, { n, sim, index: sr.index, stats: matrixStats(sim, n) });
    if (matrices.size > 12) matrices.delete(matrices.keys().next().value);
  }
  return matrices.get(key);
}

// threshold null -> automatic (about 10 links per node); always bounded below by the edge-count floor.
function buildNetwork(M, method, k, threshold, gamma) {
  const t = method === "knn" ? null : Math.max(threshold == null ? M.stats.auto : threshold, M.stats.floor);
  const edges = method === "knn" ? knnEdges(M.sim, M.n, k) : thresholdEdges(M.sim, M.n, t);
  const comm = communities(M.n, edges, gamma);
  return { edges, comm, threshold: t, nComponents: components(M.n, edges) };
}

// ------------------------------------------------------------------ messages
self.onmessage = async (e) => {
  const { id, type } = e.data;
  try {
    if (type === "table") {
      tables.set(e.data.key, e.data.table);
      if (tables.size > 8) tables.delete(tables.keys().next().value);
      self.postMessage({ id, ok: true });
    } else if (type === "analyse") {
      const { tableKey, entity, measure, minTotal, method, k, threshold, resolution } = e.data;
      const M = getMatrix(tableKey, entity, measure, minTotal);
      const net = buildNetwork(M, method, k, threshold, resolution);
      const sim = M.sim.slice();                      // copy for the main thread
      self.postMessage({
        id, ok: true, n: M.n, index: M.index, stats: M.stats, sim,
        edges: net.edges, labels: net.comm.labels, nComm: net.comm.k,
        modularity: net.comm.modularity, isolates: net.comm.isolates, nComponents: net.nComponents,
        threshold: net.threshold,
      }, [sim.buffer]);
    } else if (type === "layout") {
      // Force-directed layout, streamed back every few ticks.
      const token = ++layoutToken;
      const { n, edges, labels } = e.data;
      const nodes = Array.from({ length: n }, (_, i) => ({ i }));
      const wmax = edges.reduce((m, ed) => Math.max(m, ed[2]), 1e-9);
      const links = edges.map(([s, t, w]) => ({ source: s, target: t, w: w / wmax }));
      const deg = new Int32Array(n);
      for (const [a, b] of edges) { deg[a]++; deg[b]++; }
      const sim = forceSimulation(nodes)
        .force("link", forceLink(links).distance(l => 18 + 30 * (1 - l.w))
          .strength(l => (0.15 + 0.85 * l.w) / Math.min(deg[l.source.i], deg[l.target.i])))
        .force("charge", forceManyBody().strength(-26).distanceMax(320).theta(0.95))
        .force("x", forceX(0).strength(0.04))
        .force("y", forceY(0).strength(0.04))
        .stop();
      const ticks = 320;
      for (let t = 0; t < ticks; t++) {
        if (token !== layoutToken) return;           // superseded
        sim.tick();
        if (t % 15 === 14 || t === ticks - 1) {
          const pos = new Float32Array(2 * n);
          nodes.forEach((d, i) => { pos[2 * i] = d.x; pos[2 * i + 1] = d.y; });
          self.postMessage({ id, ok: true, pos, done: t === ticks - 1, progress: (t + 1) / ticks }, [pos.buffer]);
          await new Promise(r => setTimeout(r, 0));   // let a newer request in
        }
      }
    } else if (type === "robustness") {
      const { tableKey, entity, minTotal, resolution, configs } = e.data;
      const runs = configs.map(cfg => {
        const M = getMatrix(tableKey, entity, cfg.measure, minTotal);
        const net = buildNetwork(M, cfg.method, cfg.k, cfg.threshold ?? null, resolution);
        return { cfg, labels: asPartition(net.comm.labels), nComm: net.comm.k, modularity: net.comm.modularity,
                 isolates: net.comm.isolates, edges: net.edges.length };
      });
      const matrix = runs.map(a => runs.map(b => ari(a.labels, b.labels)));
      self.postMessage({ id, ok: true, runs: runs.map(({ labels, ...r }) => r), ari: matrix });
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.stack || err) });
  }
};
