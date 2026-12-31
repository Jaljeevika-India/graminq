"""Download motorable OpenStreetMap roads for a state via the Overpass API.

Usage:
    python tools/fetch_osm_roads.py --state Bihar --out data/raw/osm_roads_bihar.geojson

The output is a GeoJSON FeatureCollection (EPSG:4326) that can be imported with
    python tools/import_dataset.py data/raw/osm_roads_bihar.geojson --category road ...

Road classes fetched (OSM `highway` tag): motorway, trunk, primary, secondary,
tertiary (+ their _link variants), unclassified, residential, living_street.
Tracks, footpaths and service roads are excluded because they are not
reliably motorable for field teams. Edit ROAD_CLASSES to change this.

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

OVERPASS_URLS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]

ROAD_CLASSES = [
    "motorway", "motorway_link", "trunk", "trunk_link", "primary", "primary_link",
    "secondary", "secondary_link", "tertiary", "tertiary_link",
    "unclassified", "residential", "living_street",
]


# Bihar bounding box (minx, miny, maxx, maxy); queried as a grid of cells because a
# single state-wide query times out on the public Overpass servers.
BBOXES = {"Bihar": (83.30, 24.28, 88.30, 27.55)}


def build_query(bbox: tuple[float, float, float, float]) -> str:
    regex = "|".join(ROAD_CLASSES)
    minx, miny, maxx, maxy = bbox
    return f"""
[out:json][timeout:300];
way["highway"~"^({regex})$"]({miny},{minx},{maxy},{maxx});
out tags geom qt;
"""


def grid(bbox, step: float):
    minx, miny, maxx, maxy = bbox
    y = miny
    while y < maxy:
        x = minx
        while x < maxx:
            yield (round(x, 4), round(y, 4), round(min(x + step, maxx), 4), round(min(y + step, maxy), 4))
            x += step
        y += step


def fetch(query: str) -> dict:
    data = urllib.parse.urlencode({"data": query}).encode()
    last_err = None
    for url in OVERPASS_URLS:
        for attempt in range(3):
            try:
                req = urllib.request.Request(url, data=data, headers={"User-Agent": "jaljeevika-waterbody-gis/1.0"})
                with urllib.request.urlopen(req, timeout=400) as r:
                    raw = r.read()
                return json.loads(raw)
            except Exception as e:  # network / 429 / 504
                last_err = e
                print(f"  failed: {e}", flush=True)
                time.sleep(20 * (attempt + 1))
    raise SystemExit(f"Overpass download failed: {last_err}")


def to_features(osm: dict, seen: set) -> list:
    feats = []
    for el in osm.get("elements", []):
        if el.get("id") in seen:
            continue
        seen.add(el.get("id"))
        if el.get("type") != "way" or "geometry" not in el:
            continue
        coords = [[round(p["lon"], 7), round(p["lat"], 7)] for p in el["geometry"]]
        if len(coords) < 2:
            continue
        tags = el.get("tags", {})
        feats.append({
            "type": "Feature",
            "properties": {
                "osm_id": el["id"],
                "highway": tags.get("highway"),
                "name": tags.get("name"),
                "ref": tags.get("ref"),
                "surface": tags.get("surface"),
            },
            "geometry": {"type": "LineString", "coordinates": coords},
        })
    return feats


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--state", default="Bihar")
    ap.add_argument("--out", default="data/raw/osm_roads_bihar.geojson")
    ap.add_argument("--step", type=float, default=0.5, help="grid cell size in degrees")
    a = ap.parse_args()
    cells = list(grid(BBOXES[a.state], a.step))
    seen: set = set()
    feats: list = []
    for i, cell in enumerate(cells, 1):
        print(f"[{i}/{len(cells)}] cell {cell}", flush=True)
        feats.extend(to_features(fetch(build_query(cell)), seen))
        print(f"  total segments so far: {len(feats):,}", flush=True)
        time.sleep(2)
    fc = {"type": "FeatureCollection", "features": feats}
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("w", encoding="utf8") as f:
        json.dump(fc, f, separators=(",", ":"))
    print(f"Wrote {len(fc['features']):,} road segments to {out}")
    if not fc["features"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
