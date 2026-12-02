# PALP Similarity and Network Explorer

Networks of depicted subjects across the spaces, properties, insulae and regions of
Pompeii, built from [Pompeii Linked Open Data](https://p-lod.org) (P-LOD) and the
[Pompeii Artistic Landscape Project](https://palp.art) (PALP).

The site is static. It loads a small Turtle extract of the P-LOD graph into
[Oxigraph](https://github.com/oxigraph/oxigraph) (a SPARQL engine compiled to
WebAssembly) and runs every query and analysis in the browser.

## Layout

```
build.py              extracts the site data from the full P-LOD dump
site/                 the static site (deployed as-is)
  index.html
  css/style.css
  js/main.js          state, settings bar, pipeline
  js/data.js          Oxigraph loading and SPARQL
  js/analysis-worker.js  similarity, networks, Louvain, layout, ARI (Web Worker)
  js/views.js         the tabs
  js/ui.js            shared helpers
  data/depictions.ttl concepts, categories, spatial hierarchy, depictions
  data/geometry.ttl   GeoJSON outlines
  data/build-info.json
.github/workflows/pages.yml   deploys site/ to GitHub Pages
```

Libraries load from jsDelivr: `oxigraph@0.5.13` and `d3-force@3`.

## Build the data

```bash
uv run build.py                    # downloads the dump to .cache/ on first run
uv run build.py --refresh          # fetch a fresh dump
uv run build.py --dump path.ttl    # use a local copy (.ttl or .ttl.gz)
```

The build streams the dump and keeps only the predicates it needs, so it takes a few
seconds and well under 1 GB of memory. The outputs in `site/data/` are committed.

## Run locally

Browsers do not load WebAssembly or module workers from `file://`, so serve the folder:

```bash
python3 -m http.server -d site 8000
# open http://localhost:8000
```

## What the site does

The settings bar at the top applies to every tab, and each change takes effect
straight away. The settings are also kept in the URL, so any view can be linked.

| Setting | |
|---|---|
| Level | space, property, insula or region |
| Compare | spatial units (profiled by concepts) or concepts (profiled by units) |
| Subjects | top-level concept categories from the P-LOD `:broader` hierarchy (default: deity, mythological figure) |
| Count | artwork components, or distinct artworks |
| Min. total | leave out rows with fewer counts |
| Similarity | Brainerd–Robinson, cosine, Jaccard (presence), mutual information and normalised PMI (presence; signed, links from positive values only) |
| Links | k nearest neighbours, or a similarity threshold |
| Resolution | Louvain resolution |

Names of units and concepts throughout link to PALP (`https://palp.art/browse/<id>`) or P-LOD (`https://p-lod.org/id/<id>`); the viewer picks which at top right, and the choice is remembered. Clicking elsewhere in a row selects the item in the explorer.

The tabs are Overview, Counts (heatmap), Similarity matrix, Network, Communities,
Map, Robustness (ARI across measures and link rules) and Data & method, which shows
the SPARQL behind the current view.

## Data notes

- Depictions are attached to the unit that directly contains the painted feature and
  summed upwards with `:spatially-within*`. A feature recorded directly in a property
  counts for the property, its insula and region, but not at the space level.
- Greek and Roman names of the same figure are merged under the Roman name.
- Concepts with no `:broader` term are grouped as “Uncategorised”. A top-level term
  that is depicted directly, such as generic “animal”, belongs to its own category.
