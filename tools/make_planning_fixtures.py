"""Test fixtures for the browser planning engines (JJ-13 clustering, JJ-14 distances), taken from the
server implementation on real data, so the browser versions are checked against it — not against
themselves.

    python tools/make_planning_fixtures.py        # writes frontend/src/workers/__fixtures__/*.json

bihar_clusters_expected.json   one block (Benipatti, Madhubani): each water body's representative
    point (lon/lat and UTM 45N metres, the server's distance_srid), area, road distance, village; the
    server's DBSCAN groups (no size split), its split result (max 25), and a run with every rule on
    (max 12, at most 700 m wide, left-overs attached within 400 m). Border points that DBSCAN may
    give to either of two groups are listed in ambiguous_ids.
bihar_distances_expected.json  300 water bodies spread over Bihar: outline (as stored), and the
    server's road / river / canal distance (metres, polygon edge).
"""
from __future__ import annotations

import json
import math
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from app import db  # noqa: E402
from app.filters import WaterbodyFilter  # noqa: E402
from app.services.clusters import ClusterParams, compute  # noqa: E402

OUT = ROOT / "frontend" / "src" / "workers" / "__fixtures__"
BLOCK = "Benipatti"
RADIUS, MIN_SIZE, MAX_SIZE = 300.0, 3, 25   # 300 m: this dense block is one chain at 1 km
RULED = {"max_size": 12, "max_span_m": 700.0, "attach_m": 400.0}


def ambiguous(pts: dict[int, tuple[float, float]], groups: list[set[int]], eps: float, minp: int) -> list[int]:
    """Border points (not core) within eps of core points of two different groups."""
    cell = defaultdict(list)
    for i, (x, y) in pts.items():
        cell[(int(x // eps), int(y // eps))].append(i)

    def near(i):
        x, y = pts[i]
        cx, cy = int(x // eps), int(y // eps)
        return [j for dx in (-1, 0, 1) for dy in (-1, 0, 1) for j in cell[(cx + dx, cy + dy)]
                if math.dist(pts[i], pts[j]) <= eps]

    core = {i for i in pts if len(near(i)) >= minp}
    gid = {i: g for g, members in enumerate(groups) for i in members}
    out = []
    for i in pts:
        if i in core:
            continue
        gs = {gid[j] for j in near(i) if j in core and j in gid}
        if len(gs) > 1:
            out.append(i)
    return sorted(out)


def run(out: dict) -> dict:
    return {"cluster_count": out["cluster_count"], "clustered": out["clustered"],
            "unclustered": {"few": out["unclustered_few"], "limit": out["unclustered_limit"]},
            "clusters": [{"size": c["wb_count"], "span_m": round(c["span_m"], 1), "route_m": round(c["route_m"], 1),
                          "visit_order": c["member_ids"]} for c in out["clusters"]]}


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    blk = db.fetch_one("SELECT id FROM admin_unit WHERE level = 'block' AND name = %s", (BLOCK,))["id"]
    rows = db.fetch_all(
        """SELECT w.id, w.source_id, round(ST_X(w.rep_point)::numeric, 7)::float8 AS lon,
                  round(ST_Y(w.rep_point)::numeric, 7)::float8 AS lat,
                  round(ST_X(ST_Transform(w.rep_point, 32645))::numeric, 3)::float8 AS x,
                  round(ST_Y(ST_Transform(w.rep_point, 32645))::numeric, 3)::float8 AS y,
                  round(w.analysis_area_ha::numeric, 4)::float8 AS area_ha, round(w.road_dist_m::numeric, 1)::float8 AS road_m,
                  v.name AS village, b.name AS block
           FROM waterbody w LEFT JOIN admin_unit v ON v.id = w.calc_village_id LEFT JOIN admin_unit b ON b.id = w.calc_block_id
           WHERE w.calc_block_id = %s ORDER BY w.id""", (blk,))
    flt = WaterbodyFilter(block=[blk])
    plain = compute(flt, ClusterParams(radius_m=RADIUS, min_size=MIN_SIZE, max_size=None, within="block"))
    split = compute(flt, ClusterParams(radius_m=RADIUS, min_size=MIN_SIZE, max_size=MAX_SIZE, within="block"))
    ruled = compute(flt, ClusterParams(radius_m=RADIUS, min_size=MIN_SIZE, max_size=RULED["max_size"],
                                       max_span_m=RULED["max_span_m"], attach_m=RULED["attach_m"], within="block"))
    groups = [set(c["member_ids"]) for c in plain["clusters"]]
    pts = {r["id"]: (r["x"], r["y"]) for r in rows}
    fixture = {
        "about": "Server cluster planning (PostGIS ST_ClusterDBSCAN + backend/app/services/cluster_engine.py) on one real block. "
                 "x/y are UTM 45N metres (EPSG:32645), the server's distance_srid: use them for exact parity.",
        "block": BLOCK, "params": {"radius_m": RADIUS, "min_size": MIN_SIZE, "max_size": MAX_SIZE},
        "points": rows,
        "dbscan_groups": [sorted(g) for g in sorted(groups, key=lambda g: min(g))],
        "ambiguous_ids": ambiguous(pts, groups, RADIUS, MIN_SIZE),
        "split": run(split),
        "ruled": {"params": {"radius_m": RADIUS, "min_size": MIN_SIZE, **RULED}, **run(ruled)},
    }
    (OUT / "bihar_clusters_expected.json").write_text(json.dumps(fixture, separators=(",", ":")), encoding="utf8")
    print(f"clusters: {len(rows)} points, {len(groups)} DBSCAN groups, {len(fixture['ambiguous_ids'])} ambiguous, "
          f"{split['cluster_count']} clusters after split, {ruled['cluster_count']} with every rule")

    drows = db.fetch_all(
        """SELECT w.id, ST_AsGeoJSON(w.geom, 7)::json AS geom,
                  round(w.road_dist_m::numeric, 1)::float8 AS road_m, round(w.river_dist_m::numeric, 1)::float8 AS river_m,
                  round(w.canal_dist_m::numeric, 1)::float8 AS canal_m, round(w.analysis_area_ha::numeric, 4)::float8 AS area_ha
           FROM waterbody w TABLESAMPLE SYSTEM (1) REPEATABLE (42)
           WHERE w.road_dist_m IS NOT NULL AND ST_NPoints(w.geom) <= 400
           ORDER BY w.id LIMIT 300""")
    (OUT / "bihar_distances_expected.json").write_text(json.dumps({
        "about": "Server distances (PostGIS, OSM layers loaded 23 Sep 2026) from each water body's outline to the "
                 "nearest road / river / canal, metres. OSM changes over time: compare distributions, not every value.",
        "road_classes_in_db": "OSM highway lines as loaded by tools/fetch_osm.py",
        "items": drows}, separators=(",", ":")), encoding="utf8")
    print(f"distances: {len(drows)} water bodies")


if __name__ == "__main__":
    main()
