"""Build the data for the PALP Network Explorer.

Reads the full P-LOD graph (https://p-lod.org/downloads/p-lod-latest.ttl.gz),
keeps only the triples the explorer needs, and writes two small Turtle files
that the site loads into Oxigraph (WASM) and queries with SPARQL in the browser:

  site/data/depictions.ttl  concepts and their top-level categories; the
                            spatial hierarchy (space -> property -> insula ->
                            region); and, for each unit that directly contains
                            painted features, what those paintings depict.
  site/data/geometry.ttl    GeoJSON geometry for every unit in that hierarchy
                            and for all insulae and regions (map background).

plus site/data/build-info.json (source date and counts).

Usage:
  uv run build.py                    # download the dump (cached in .cache/)
  uv run build.py --refresh          # re-download even if cached
  uv run build.py --dump path.ttl    # use a local copy (.ttl or .ttl.gz)
"""
from __future__ import annotations

import argparse
import datetime as dt
import gzip
import email.utils
import json
import os
import re
import shutil
import sys
import time
import urllib.request
from collections import defaultdict
from pathlib import Path

from pyoxigraph import Quad, RdfFormat, Store, parse

ROOT = Path(__file__).resolve().parent
CACHE = ROOT / ".cache"
OUT = ROOT / "site" / "data"
DUMP_URL = "https://p-lod.org/downloads/p-lod-latest.ttl.gz"

P = "urn:p-lod:id:"
RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type"
RDFS_LABEL = "http://www.w3.org/2000/01/rdf-schema#label"
KEEP = {RDF_TYPE, RDFS_LABEL} | {P + p for p in (
    "is-part-of", "spatially-within", "depicts", "created-on-surface-of", "broader",
    "plod-english-title", "has-space-characterization", "wikidata-url")}

LEVELS = ["space", "property", "insula", "region"]          # finest to coarsest

# Greek and Roman names for the same figure are separate concepts in P-LOD.
# They are merged here so that, e.g., Zeus and Jupiter count as one concept.
GREEK_TO_ROMAN = {
    "zeus": "jupiter", "hera": "juno", "athena": "minerva", "aphrodite": "venus",
    "ares": "mars", "eros": "cupid", "amor": "cupid", "nike": "victory",
    "poseidon": "neptune", "artemis": "diana", "selene": "luna", "demeter": "ceres",
    "hermes": "mercury", "hephaestus": "vulcan", "dionysus": "bacchus",
}
UNCATEGORISED = "uncategorised"
DEFAULT_CATEGORIES = ["deity", "mythological_figure", "mythological_creature", "animal"]

PREFIXES = "PREFIX : <urn:p-lod:id:>\nPREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>\n"


def log(*a):
    print(*a, file=sys.stderr, flush=True)


# --------------------------------------------------------------------------- input
def fetch_dump(refresh: bool) -> Path:
    CACHE.mkdir(exist_ok=True)
    path = CACHE / "p-lod-latest.ttl.gz"
    if path.exists() and not refresh:
        return path
    log(f"downloading {DUMP_URL}")
    tmp = path.with_suffix(".part")
    with urllib.request.urlopen(DUMP_URL) as r, open(tmp, "wb") as f:
        shutil.copyfileobj(r, f)
        modified = r.headers.get("Last-Modified")
    if modified:   # keep the server's date, so build-info reports when the dump was made
        ts = email.utils.parsedate_to_datetime(modified).timestamp()
        os.utime(tmp, (ts, ts))
    tmp.replace(path)
    return path


def load(dump: Path) -> Store:
    """Stream the dump, keeping only the predicates the explorer uses."""
    t = time.time()
    opener = gzip.open if dump.suffix == ".gz" else open
    store = Store()
    with opener(dump, "rb") as f:
        store.bulk_extend(
            Quad(tr.subject, tr.predicate, tr.object)
            for tr in parse(input=f, format=RdfFormat.TURTLE)
            if tr.predicate.value in KEEP)
    log(f"loaded {len(store):,} triples in {time.time() - t:.1f}s")
    return store


def geojson_for(dump: Path, wanted: set[str]) -> dict[str, dict]:
    """Second pass over the dump for geometry of the wanted units only."""
    opener = gzip.open if dump.suffix == ".gz" else open
    out = {}
    with opener(dump, "rb") as f:
        for tr in parse(input=f, format=RdfFormat.TURTLE):
            if tr.predicate.value == P + "geojson":
                s = tr.subject.value.removeprefix(P)
                if s in wanted:
                    out[s] = json.loads(tr.object.value).get("geometry")
    return out


def rows(store: Store, query: str):
    res = store.query(PREFIXES + query)
    names = [v.value for v in res.variables]
    for sol in res:
        yield {n: (sol[n].value if sol[n] is not None else None) for n in names}


def short(v: str | None) -> str | None:
    return v.removeprefix(P) if v else v


# --------------------------------------------------------------------------- extraction
def extract(store: Store):
    # 1. Concepts and their top-level categories (ancestors with no broader term).
    concept_cats: dict[str, set[str]] = defaultdict(set)
    for r in rows(store, """
        SELECT ?concept ?top WHERE {
          ?concept a :concept ; :broader+ ?top .
          FILTER NOT EXISTS { ?top :broader ?any }
        }"""):
        concept_cats[short(r["concept"])].add(short(r["top"]))

    labels: dict[str, str] = {}
    wikidata: dict[str, str] = {}
    for r in rows(store, """
        SELECT ?x ?label ?wd WHERE {
          ?x a :concept .
          OPTIONAL { ?x rdfs:label ?label }
          OPTIONAL { ?x :wikidata-url ?wd }
        }"""):
        x = short(r["x"])
        if r["label"]:
            labels.setdefault(x, r["label"])
        if r["wd"]:
            wikidata.setdefault(x, r["wd"])

    # 2. Spatial units and the direct :spatially-within links between them.
    unit_type: dict[str, str] = {}
    for r in rows(store, "SELECT ?x ?t WHERE { ?x a ?t . VALUES ?t { :space :property :insula :region } }"):
        unit_type[short(r["x"])] = short(r["t"])
    within: dict[str, str] = {}
    for r in rows(store, "SELECT ?x ?p WHERE { ?x :spatially-within ?p }"):
        within[short(r["x"])] = short(r["p"])
    parent = {x: p for x, p in within.items() if x in unit_type and p in unit_type}

    # 3. Depictions, counted at the unit that directly contains the painted feature.
    #    components: distinct artwork components depicting the concept
    #    artworks:   distinct artworks with at least one such component
    depictions: dict[tuple[str, str], list[int]] = {}
    skipped = 0
    for r in rows(store, """
        SELECT ?feature ?concept (COUNT(DISTINCT ?comp) AS ?nc) (COUNT(DISTINCT ?art) AS ?na) WHERE {
          ?comp a :artwork-component ; :depicts ?concept ; :is-part-of+ ?art .
          ?concept a :concept .
          ?art a :artwork ; :created-on-surface-of ?feature .
        } GROUP BY ?feature ?concept"""):
        unit = within.get(short(r["feature"]))
        while unit and unit not in unit_type and unit in within:   # feature within feature
            unit = within[unit]
        if unit not in unit_type:
            skipped += int(r["nc"])
            continue
        concept = short(r["concept"])
        concept = GREEK_TO_ROMAN.get(concept, concept)
        acc = depictions.setdefault((unit, concept), [0, 0])
        acc[0] += int(r["nc"])
        acc[1] += int(r["na"])
    if skipped:
        log(f"note: {skipped} depicting components are on features with no space/property/insula/region")

    # Merge category sets and labels of Greek names into their Roman equivalents.
    for greek, roman in GREEK_TO_ROMAN.items():
        concept_cats[roman] |= concept_cats.pop(greek, set())
    # A top-level term depicted directly (e.g. generic "animal") belongs to its own
    # category; concepts with no :broader term at all go into "uncategorised".
    tops = {c for cs in concept_cats.values() for c in cs}
    used_concepts = {c for _, c in depictions}
    for c in used_concepts:
        if c in tops:
            concept_cats[c].add(c)
    uncategorised = sorted(c for c in used_concepts if not concept_cats.get(c))
    for c in uncategorised:
        concept_cats[c].add(UNCATEGORISED)

    units: set[str] = set()
    for u, _ in depictions:
        while u and u not in units:
            units.add(u)
            u = parent.get(u)
    units |= {u for u, t in unit_type.items() if t in ("insula", "region")}

    unit_info: dict[str, dict] = {u: {} for u in units}
    for r in rows(store, """
        SELECT ?x ?label ?title ?sc WHERE {
          { ?x rdfs:label ?label } UNION { ?x :plod-english-title ?title }
          UNION { ?x :has-space-characterization ?sc }
        }"""):
        x = short(r["x"])
        if x not in unit_info:
            continue
        info = unit_info[x]
        if r["label"]:
            info.setdefault("label", r["label"])
        if r["title"]:
            info.setdefault("titles", set()).add(r["title"])
        if r["sc"]:
            sc = short(r["sc"])
            info["characterization"] = sc

    labels[UNCATEGORISED] = "Uncategorised (no broader term)"
    wanted = {c for cs in concept_cats.values() for c in cs}
    wanted |= {i["characterization"] for i in unit_info.values() if "characterization" in i}
    for r in rows(store, "SELECT ?x ?label WHERE { ?x rdfs:label ?label }"):
        x = short(r["x"])
        if x in wanted:
            labels.setdefault(x, r["label"])

    return dict(concept_cats=concept_cats, labels=labels, wikidata=wikidata, depictions=depictions,
                unit_type=unit_type, parent=parent, units=units, unit_info=unit_info,
                uncategorised=uncategorised)


# --------------------------------------------------------------------------- output
_SAFE = re.compile(r"^[A-Za-z_][A-Za-z0-9_\-]*$")


def term(local: str) -> str:
    return f":{local}" if _SAFE.match(local) else f"<{P}{local}>"


def lit(s: str) -> str:
    return json.dumps(s, ensure_ascii=False)


def pretty(local: str) -> str:
    return local.replace("_", " ").capitalize()


def write_depictions(d: dict, source_date: str) -> str:
    dep, cats, labels = d["depictions"], d["concept_cats"], d["labels"]
    used_concepts = sorted({c for _, c in dep})
    used_cats = sorted({c for co in used_concepts for c in cats.get(co, ())})
    by_unit: dict[str, list] = defaultdict(list)
    for (u, c), (nc, na) in dep.items():
        by_unit[u].append((c, nc, na))

    L = []
    w = L.append
    w("@prefix : <urn:p-lod:id:> .")
    w("@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .")
    w("")
    w("# PALP Network Explorer data, derived from the P-LOD graph")
    w(f"# ({DUMP_URL}, {source_date}) by build.py.")
    w("#")
    w("# :category links each concept to its top-level ancestor(s) in the P-LOD")
    w("# :broader hierarchy (a top-level term is its own category; concepts with no")
    w("# :broader term are in :uncategorised). Greek names are merged into Roman")
    w("# ones (zeus -> jupiter).")
    w("# Units nest with :spatially-within (space -> property -> insula -> region).")
    w("# :has-depiction is attached to the unit that directly contains the painted")
    w("# feature; roll up with :spatially-within* . :components counts distinct")
    w("# artwork components depicting the concept, :artworks distinct artworks.")
    w("")
    w("# --- categories ---")
    for c in used_cats:
        w(f"{term(c)} a :category ; rdfs:label {lit(labels.get(c, pretty(c)))} .")
    w("")
    w("# --- concepts ---")
    for c in used_concepts:
        parts = [f"{term(c)} a :concept", f"rdfs:label {lit(labels.get(c, pretty(c)))}"]
        if cats.get(c):
            parts.append(":category " + ", ".join(term(x) for x in sorted(cats[c])))
        if c in d["wikidata"]:
            parts.append(f":wikidata-url <{d['wikidata'][c]}>")
        w(" ;\n    ".join(parts) + " .")
    w("")
    w("# --- spatial units ---")
    chars = set()
    order = {t: i for i, t in enumerate(reversed(LEVELS))}
    for u in sorted(d["units"], key=lambda u: (order.get(d["unit_type"].get(u), 9), u)):
        info = d["unit_info"].get(u, {})
        parts = [f"{term(u)} a :{d['unit_type'][u]}"]
        if info.get("label"):
            parts.append(f"rdfs:label {lit(info['label'])}")
        for t in sorted(info.get("titles", ())):
            parts.append(f":plod-english-title {lit(t)}")
        if info.get("characterization"):
            chars.add(info["characterization"])
            parts.append(f":has-space-characterization {term(info['characterization'])}")
        if u in d["parent"]:
            parts.append(f":spatially-within {term(d['parent'][u])}")
        w(" ;\n    ".join(parts) + " .")
    for c in sorted(chars):
        w(f"{term(c)} rdfs:label {lit(labels.get(c, pretty(c)))} .")
    w("")
    w("# --- depictions ---")
    for u in sorted(by_unit):
        deps = ",\n        ".join(f"[ :depicts {term(c)} ; :components {nc} ; :artworks {na} ]"
                                  for c, nc, na in sorted(by_unit[u]))
        w(f"{term(u)} :has-depiction\n        {deps} .")
    return "\n".join(L) + "\n"


def round_coords(x, nd=6):
    """Round positions to nd decimals and drop any Z value."""
    if x and isinstance(x[0], (int, float)):
        return [round(x[0], nd), round(x[1], nd)]
    return [round_coords(v, nd) for v in x]


def write_geometry(geoms: dict[str, dict]) -> str:
    L = ["@prefix : <urn:p-lod:id:> .", "",
         "# GeoJSON geometry (WGS84 lon/lat, 6 decimals) for the units in depictions.ttl.", ""]
    for u in sorted(geoms):
        g = geoms[u]
        if not g or g.get("type") not in ("Polygon", "MultiPolygon") or not g.get("coordinates"):
            continue
        g = {"type": g["type"], "coordinates": round_coords(g["coordinates"])}
        L.append(f"{term(u)} :geojson {lit(json.dumps(g, separators=(',', ':')))} .")
    return "\n".join(L) + "\n"


def validate(text: str, name: str):
    s = Store()
    s.load(text.encode(), format=RdfFormat.TURTLE)
    log(f"{name}: {len(text) / 1024:,.0f} KB, {len(s):,} triples (parses OK)")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dump", type=Path, help="local copy of the P-LOD dump (.ttl or .ttl.gz)")
    ap.add_argument("--refresh", action="store_true", help="re-download the dump")
    args = ap.parse_args()

    dump = args.dump or fetch_dump(args.refresh)
    source_date = dt.datetime.fromtimestamp(dump.stat().st_mtime, dt.timezone.utc).date().isoformat()
    store = load(dump)
    d = extract(store)
    del store

    t = time.time()
    geoms = geojson_for(dump, d["units"])
    log(f"geometry for {len(geoms):,}/{len(d['units']):,} units in {time.time() - t:.1f}s")

    OUT.mkdir(parents=True, exist_ok=True)
    dep_ttl = write_depictions(d, source_date)
    geo_ttl = write_geometry(geoms)
    validate(dep_ttl, "depictions.ttl")
    validate(geo_ttl, "geometry.ttl")
    (OUT / "depictions.ttl").write_text(dep_ttl, encoding="utf-8")
    (OUT / "geometry.ttl").write_text(geo_ttl, encoding="utf-8")

    by_level = defaultdict(int)
    for u in d["units"]:
        by_level[d["unit_type"][u]] += 1
    cat_counts = defaultdict(int)
    for (u, c), (nc, na) in d["depictions"].items():
        for cat in d["concept_cats"].get(c, ()):
            cat_counts[cat] += nc
    info = dict(
        built=dt.date.today().isoformat(), source=DUMP_URL, source_date=source_date,
        default_categories=DEFAULT_CATEGORIES, levels=LEVELS,
        units=dict(by_level), concepts=len({c for _, c in d["depictions"]}),
        components=sum(v[0] for v in d["depictions"].values()),
        category_components=dict(sorted(cat_counts.items(), key=lambda kv: -kv[1])),
        uncategorised_concepts=len(d["uncategorised"]))
    (OUT / "build-info.json").write_text(json.dumps(info, indent=1) + "\n")
    log(json.dumps(info, indent=1))


if __name__ == "__main__":
    main()
