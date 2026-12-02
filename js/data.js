// Data layer: loads the Turtle files into Oxigraph (WASM) and answers SPARQL.
import init, { Store } from "https://cdn.jsdelivr.net/npm/oxigraph@0.5.13/web.js";

const P = "urn:p-lod:id:";
const strip = v => (v.startsWith(P) ? v.slice(P.length) : v);
export const PREFIXES = "PREFIX : <urn:p-lod:id:>\nPREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>\n";

let store;
let geometryLoaded = null;

async function text(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.text();
}

export async function loadData() {
  const [ , ttl, info] = await Promise.all([
    init(),
    text("data/depictions.ttl"),
    fetch("data/build-info.json").then(r => r.json()),
  ]);
  store = new Store();
  store.load(ttl, { format: "text/turtle" });
  return { info, size: store.size, ...readCatalogue() };
}

export function loadGeometry() {
  if (!geometryLoaded) {
    geometryLoaded = text("data/geometry.ttl").then(ttl => {
      store.load(ttl, { format: "text/turtle" });
      const geom = new Map();
      for (const r of select(`SELECT ?u ?g WHERE { ?u :geojson ?g }`)) geom.set(strip(r.u), JSON.parse(r.g));
      return geom;
    });
  }
  return geometryLoaded;
}

export function select(query) {
  const out = [];
  for (const row of store.query(PREFIXES + query)) {
    const o = {};
    for (const [k, v] of row) o[k] = v.value;
    out.push(o);
  }
  return out;
}

// Everything about concepts, categories and units that the interface shows.
function readCatalogue() {
  const categories = new Map();     // id -> {id, label, concepts: Set}
  for (const r of select(`SELECT ?c ?label WHERE { ?c a :category ; rdfs:label ?label }`))
    categories.set(strip(r.c), { id: strip(r.c), label: r.label, concepts: new Set() });

  const concepts = new Map();       // id -> {id, label, categories: [], wikidata}
  for (const r of select(`SELECT ?c ?label ?cat ?wd WHERE {
      ?c a :concept ; rdfs:label ?label .
      OPTIONAL { ?c :category ?cat } OPTIONAL { ?c :wikidata-url ?wd } }`)) {
    const id = strip(r.c);
    if (!concepts.has(id)) concepts.set(id, { id, label: r.label, categories: [], wikidata: r.wd });
    if (r.cat) {
      const cat = strip(r.cat);
      if (!concepts.get(id).categories.includes(cat)) concepts.get(id).categories.push(cat);
      categories.get(cat)?.concepts.add(id);
    }
  }

  const units = new Map();          // id -> {id, type, label, titles, characterization, parent}
  for (const r of select(`SELECT ?u ?t ?p ?label ?title ?ch ?chl WHERE {
      ?u a ?t . VALUES ?t { :space :property :insula :region }
      OPTIONAL { ?u :spatially-within ?p }
      OPTIONAL { ?u rdfs:label ?label }
      OPTIONAL { ?u :plod-english-title ?title }
      OPTIONAL { ?u :has-space-characterization ?ch . OPTIONAL { ?ch rdfs:label ?chl } } }`)) {
    const id = strip(r.u);
    if (!units.has(id)) units.set(id, { id, type: strip(r.t), parent: r.p && strip(r.p), label: r.label,
                                        titles: [], characterization: r.chl || (r.ch && strip(r.ch)) });
    if (r.title && !units.get(id).titles.includes(r.title)) units.get(id).titles.push(r.title);
  }
  return { categories, concepts, units };
}

// The roll-up query: depictions of concepts in the selected categories, summed
// from the unit that directly holds each painted feature up to units of `level`.
export function rollupQuery(level, cats, weight) {
  const values = cats.filter(c => /^[A-Za-z0-9_]+$/.test(c)).map(c => ":" + c).join(" ");
  const measure = weight === "artworks" ? ":artworks" : ":components";
  return `SELECT ?unit ?concept (SUM(?n) AS ?count) WHERE {
  { SELECT DISTINCT ?concept WHERE {
      VALUES ?category { ${values} }
      ?concept :category ?category .
  } }
  ?direct :has-depiction ?d .
  ?d :depicts ?concept ; ${measure} ?n .
  ?direct :spatially-within* ?unit .
  ?unit a :${level} .
}
GROUP BY ?unit ?concept`;
}

// -> {units: [id], concepts: [id], cells: Int32Array [u, c, count, ...]}
export function rollup(level, cats, weight) {
  if (!cats.length) return { units: [], concepts: [], cells: new Int32Array(0), query: "" };
  const query = rollupQuery(level, cats, weight);
  const res = select(query);
  const us = new Map(), cs = new Map();
  for (const r of res) { us.set(r.unit, 0); cs.set(r.concept, 0); }
  const units = [...us.keys()].sort(), concepts = [...cs.keys()].sort();
  units.forEach((u, i) => us.set(u, i));
  concepts.forEach((c, i) => cs.set(c, i));
  const cells = new Int32Array(res.length * 3);
  res.forEach((r, i) => {
    cells[3 * i] = us.get(r.unit);
    cells[3 * i + 1] = cs.get(r.concept);
    cells[3 * i + 2] = parseInt(r.count, 10);
  });
  return { units: units.map(strip), concepts: concepts.map(strip), cells, query: PREFIXES + query };
}
