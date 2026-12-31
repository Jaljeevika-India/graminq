"""Download OpenStreetMap layers for a state bounding box via the Overpass API.

    python tools/fetch_osm.py --kind water --state Bihar --out-dir data/raw/osm_water
        -> rivers.geojson, canals.geojson, streams.geojson, dams.geojson
    python tools/fetch_osm.py --kind roads --state Bihar --out-dir data/raw
        -> roads.geojson
    python tools/fetch_osm.py --kind water_main --bbox 85.9,25.9,86.4,26.4 --out-dir data/raw/area
        -> any area; water_main = rivers, canals, dams only (fast), water_minor = streams/drains

Every downloaded grid cell is saved under <out-dir>/cells, so an interrupted or
partly failed run resumes: run the same command again and only the missing
cells are fetched. Afterwards load the layers with tools/load_osm_water.py.

Queried as a grid of cells (a single state-wide query times out on the public
servers); features on cell edges are de-duplicated by OSM id.  Import each file
as its own layer, e.g.

    python tools/import_dataset.py data/raw/osm_water/rivers.geojson --category river \
        --name "OSM rivers (Bihar)" --source "OpenStreetMap contributors" --license "ODbL 1.0" \
        --id-field osm_id --name-field name --class-field waterway

Data © OpenStreetMap contributors, ODbL 1.0.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

OVERPASS_URLS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"]

# state bounding boxes (minx, miny, maxx, maxy). Add states as needed.
BBOXES = {
    "Bihar": (83.30, 24.28, 88.30, 27.55),
    "Jharkhand": (83.32, 21.96, 87.96, 25.35),
    "Maharashtra": (72.60, 15.60, 80.90, 22.03),
    "Uttar Pradesh": (77.08, 23.87, 84.64, 30.41),
    "Odisha": (81.38, 17.80, 87.49, 22.57),
}

ROAD_CLASSES = ["motorway", "motorway_link", "trunk", "trunk_link", "primary", "primary_link",
                "secondary", "secondary_link", "tertiary", "tertiary_link", "unclassified", "residential",
                "living_street"]

def water_split(t: dict) -> str:
    return ("dams" if t.get("waterway") in ("dam", "weir") or t.get("man_made") == "dam"
            else "rivers" if t.get("waterway") == "river"
            else "canals" if t.get("waterway") == "canal"
            else "streams")


KINDS = {
    "roads": {
        "query": 'way["highway"~"^({})$"]({{bbox}});'.format("|".join(ROAD_CLASSES)),
        "split": lambda t: "roads",
        "class_tag": "highway",
    },
    "water": {
        "query": ('way["waterway"~"^(river|canal|stream|drain|ditch|dam|weir)$"]({bbox});'
                  'node["waterway"~"^(dam|weir)$"]({bbox});'
                  'way["man_made"="dam"]({bbox});node["man_made"="dam"]({bbox});'),
        "split": water_split,
        "class_tag": "waterway",
    },
    # the same water layers in two lighter passes (the full "water" query times out on dense cells):
    "water_main": {   # rivers, canals, dams: needed for the river / canal distance filters
        "query": ('way["waterway"~"^(river|canal|dam|weir)$"]({bbox});'
                  'node["waterway"~"^(dam|weir)$"]({bbox});'
                  'way["man_made"="dam"]({bbox});node["man_made"="dam"]({bbox});'),
        "split": water_split,
        "class_tag": "waterway",
    },
    "water_minor": {  # streams, drains, ditches
        "query": 'way["waterway"~"^(stream|drain|ditch)$"]({bbox});',
        "split": water_split,
        "class_tag": "waterway",
    },
}


class FetchFailed(Exception):
    pass


def fetch(query: str) -> dict:
    data = urllib.parse.urlencode({"data": query}).encode()
    last = None
    for url in OVERPASS_URLS:
        for attempt in range(3):
            try:
                req = urllib.request.Request(url, data=data, headers={"User-Agent": "jaljeevika-waterbody-gis/1.0"})
                with urllib.request.urlopen(req, timeout=400) as r:
                    return json.loads(r.read())
            except Exception as e:  # 429 / 504 / network
                last = e
                print(f"  failed: {e}", flush=True)
                time.sleep(20 * (attempt + 1))
    raise FetchFailed(str(last))


def grid(bbox, step):
    minx, miny, maxx, maxy = bbox
    y = miny
    while y < maxy:
        x = minx
        while x < maxx:
            yield (round(x, 4), round(y, 4), round(min(x + step, maxx), 4), round(min(y + step, maxy), 4))
            x += step
        y += step


def to_feature(el: dict, class_tag: str) -> dict | None:
    tags = el.get("tags", {})
    if el["type"] == "node":
        geom = {"type": "Point", "coordinates": [round(el["lon"], 7), round(el["lat"], 7)]}
    else:
        pts = [[round(p["lon"], 7), round(p["lat"], 7)] for p in el.get("geometry", [])]
        if len(pts) < 2:
            return None
        closed = len(pts) >= 4 and pts[0] == pts[-1] and tags.get("area") != "no" and el["type"] == "way" \
            and tags.get("man_made") == "dam"
        geom = {"type": "Polygon", "coordinates": [pts]} if closed else {"type": "LineString", "coordinates": pts}
    return {"type": "Feature",
            "properties": {"osm_id": f"{el['type'][0]}{el['id']}", class_tag: tags.get(class_tag) or tags.get("man_made"),
                           "name": tags.get("name"), "name_hi": tags.get("name:hi"), "ref": tags.get("ref"),
                           "surface": tags.get("surface"), "intermittent": tags.get("intermittent"),
                           "width": tags.get("width")},
            "geometry": geom}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--kind", choices=list(KINDS), required=True)
    ap.add_argument("--state", default="Bihar", choices=list(BBOXES))
    ap.add_argument("--bbox", help="any area instead of a state: minlon,minlat,maxlon,maxlat (e.g. 85.9,25.9,86.4,26.4)")
    ap.add_argument("--out-dir", default="data/raw")
    ap.add_argument("--step", type=float, default=0.5)
    ap.add_argument("--assemble-only", action="store_true", help="only write the output files from downloaded cells")
    a = ap.parse_args()
    kind = KINDS[a.kind]
    bbox = tuple(float(v) for v in a.bbox.split(",")) if a.bbox else BBOXES[a.state]
    if len(bbox) != 4 or not (bbox[0] < bbox[2] and bbox[1] < bbox[3]):
        raise SystemExit("--bbox must be minlon,minlat,maxlon,maxlat")
    cells = list(grid(bbox, a.step))
    d = Path(a.out_dir)
    cache = d / "cells"
    cache.mkdir(parents=True, exist_ok=True)

    # 1. download each cell once; every finished cell is saved, so an interrupted run resumes
    failed = []
    for i, cell in enumerate(cells, 1):
        f = cache / f"{a.kind}_{'_'.join(f'{v:g}' for v in cell)}.json"
        if f.exists() or a.assemble_only:
            continue
        minx, miny, maxx, maxy = cell
        body = kind["query"].replace("{bbox}", f"{miny},{minx},{maxy},{maxx}")
        try:
            osm = fetch(f"[out:json][timeout:300];({body});out tags geom qt;")
        except FetchFailed as e:
            failed.append(cell)
            print(f"[{i}/{len(cells)}] {cell} -> FAILED ({e}); re-run later to retry this cell", flush=True)
            continue
        part: dict[str, list] = {}
        for el in osm.get("elements", []):
            feat = to_feature(el, kind["class_tag"])
            if feat:
                part.setdefault(kind["split"](el.get("tags", {})), []).append(feat)
        tmp = f.with_suffix(".tmp")
        tmp.write_text(json.dumps(part, separators=(",", ":")), encoding="utf8")
        tmp.replace(f)
        print(f"[{i}/{len(cells)}] {cell} -> " + ", ".join(f"{k}: {len(v):,}" for k, v in sorted(part.items())), flush=True)
        time.sleep(2)

    # 2. merge the cells (features on cell edges appear twice: de-duplicate by OSM id)
    out: dict[str, list] = {}
    seen: set = set()
    have = 0
    for cell in cells:
        f = cache / f"{a.kind}_{'_'.join(f'{v:g}' for v in cell)}.json"
        if not f.exists():
            continue
        have += 1
        for name, feats in json.loads(f.read_text(encoding="utf8")).items():
            for feat in feats:
                if feat["properties"]["osm_id"] not in seen:
                    seen.add(feat["properties"]["osm_id"])
                    out.setdefault(name, []).append(feat)
    for name, feats in out.items():
        p = d / f"{name}.geojson"
        p.write_text(json.dumps({"type": "FeatureCollection", "features": feats}, separators=(",", ":")), encoding="utf8")
        print(f"Wrote {len(feats):,} features to {p}")
    missing = len(cells) - have
    print(f"{have} of {len(cells)} cells downloaded" + (f"; {missing} missing: run the same command again to fetch them" if missing else ""))
    if not out:
        sys.exit(1)
    if missing:
        sys.exit(2)


if __name__ == "__main__":
    main()
