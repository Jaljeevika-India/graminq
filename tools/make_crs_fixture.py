"""Test points for the browser's coordinate conversion (frontend/src/workers/reproject.ts), made by
PostGIS, so Quick view is checked against the server's own ST_Transform, not against itself.

    python tools/make_crs_fixture.py     # writes frontend/src/workers/__fixtures__/crs_points_expected.json

For every coordinate system Quick view converts: points across the part of India where files use
it, as lon/lat and as the x/y PostGIS gives in that system.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from app import db  # noqa: E402

OUT = ROOT / "frontend" / "src" / "workers" / "__fixtures__" / "crs_points_expected.json"
INDIA = [(lon, lat) for lon in (69.5, 73.0, 77.04, 80.0, 84.5, 88.3, 93.0, 96.5) for lat in (8.5, 13.0, 18.56, 23.0, 26.05, 30.0, 34.5)]
# where each system is used: (srid, lon range)
SYSTEMS = [(7755, (66, 100)), (3857, (66, 100))] \
    + [(32600 + z, (6 * z - 186 - 1, 6 * z - 180 + 1)) for z in (42, 43, 44, 45, 46, 47)] \
    + [(24378, (66, 76)), (24379, (68, 82)), (24380, (84, 98)), (24381, (74, 88)), (24383, (74, 88))]


def main() -> None:
    out = {"about": "PostGIS ST_Transform of lon/lat points into each coordinate system (x/y in its units).",
           "systems": {}}
    for srid, (lo, hi) in SYSTEMS:
        pts = [(x, y) for x, y in INDIA if lo <= x <= hi] or [((lo + hi) / 2, 20.0)]
        if srid in (24378, 24379, 24380, 24381, 24383):      # Kalianpur zones: near their own latitude band
            lat0 = {24378: 32.5, 24379: 26.0, 24380: 26.0, 24381: 19.0, 24383: 12.0}[srid]
            pts = [(x, y) for x, y in pts if abs(y - lat0) <= 5] or [((lo + hi) / 2, lat0)]
        rows = db.fetch_all(
            """SELECT lon, lat, ST_X(p) AS x, ST_Y(p) AS y FROM (
                   SELECT lon, lat, ST_Transform(ST_SetSRID(ST_MakePoint(lon, lat), 4326), %s) AS p
                   FROM unnest(%s::float8[], %s::float8[]) AS u(lon, lat)) s""",
            (srid, [p[0] for p in pts], [p[1] for p in pts]))
        out["systems"][str(srid)] = [[r["lon"], r["lat"], round(r["x"], 4), round(r["y"], 4)] for r in rows]
    OUT.write_text(json.dumps(out, indent=0), encoding="utf8")
    print(f"{sum(len(v) for v in out['systems'].values())} points in {len(out['systems'])} systems -> {OUT.name}")


if __name__ == "__main__":
    main()
