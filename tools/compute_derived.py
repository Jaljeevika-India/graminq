"""Recompute all DERIVED water-body fields in PostGIS (chunked).

Run after loading or changing admin boundaries or roads, or after changing
app_setting.area_srid / distance_srid.

    python tools/compute_derived.py                 # every water body
    python tools/compute_derived.py --dataset 3     # one dataset
    python tools/compute_derived.py --distances river,canal   # only these distances (fast, after loading a layer)
"""
from __future__ import annotations

import argparse
import time

from common import connect, database_url
from import_dataset import derive_all


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dataset", type=int)
    ap.add_argument("--chunk", type=int, default=2000)
    ap.add_argument("--distances", help="comma list of road,river,canal: refresh only these distances")
    ap.add_argument("--database-url")
    a = ap.parse_args()
    conn = connect(database_url(a.database_url))
    if a.distances:
        cats = [c.strip() for c in a.distances.split(",") if c.strip()]
        ids = [r["id"] for r in conn.execute(
            "SELECT id FROM waterbody WHERE (%s::int IS NULL OR dataset_id = %s) ORDER BY id",
            (a.dataset, a.dataset)).fetchall()]
        step = max(a.chunk, 5000)
        col = {"road": "road_dist_m", "river": "river_dist_m", "canal": "canal_dist_m"}
        for cat in cats:
            if cat not in col:
                raise SystemExit(f"--distances accepts {', '.join(col)}")
            frozen = (conn.execute("SELECT jj_setting('frozen_distances') AS v").fetchone()["v"] or "").split(",")
            if cat in frozen:
                print(f"  {cat}: distances are frozen in this database (compact copy without the {cat} network): kept")
                continue
            t0 = time.time()
            # long rivers / canals make nearest-neighbour search slow: cut them into short pieces first
            conn.execute("DROP TABLE IF EXISTS _jj_parts")
            conn.execute(
                """CREATE TEMP TABLE _jj_parts AS
                   SELECT lf.id AS fid, ST_Subdivide(lf.geom_m, 32) AS g
                   FROM layer_feature lf JOIN dataset d ON d.id = lf.dataset_id
                   WHERE lf.category = %s AND d.is_active AND d.status <> 'deleted'""", (cat,))
            n_parts = conn.execute("SELECT count(*) AS n FROM _jj_parts").fetchone()["n"]
            conn.execute("CREATE INDEX ON _jj_parts USING gist (g)")
            conn.execute("ANALYZE _jj_parts")
            print(f"  {cat}: {n_parts:,} line pieces", flush=True)
            extra = ", nearest_road_id = s.fid" if cat == "road" else ""
            for i in range(0, len(ids), step):
                if n_parts == 0:
                    conn.execute(f"UPDATE waterbody SET {col[cat]} = NULL WHERE id = ANY(%s)", (ids[i:i + step],))
                else:
                    # same rule as jj_nearest_layer_dist: nothing within distance_search_max_m -> NULL
                    conn.execute(
                        f"""UPDATE waterbody w SET {col[cat]} = s.d{extra}, updated_at = now()
                            FROM (SELECT w2.id, nn.fid, nn.d / jj_dist_scale(w2.rp, jj_setting('distance_srid')::int) AS d
                                  FROM (SELECT id, ST_Transform(geom, jj_setting('distance_srid')::int) AS gm,
                                               coalesce(rep_point, ST_PointOnSurface(geom)) AS rp
                                        FROM waterbody WHERE id = ANY(%s)) w2
                                  LEFT JOIN LATERAL (
                                      SELECT p.fid, ST_Distance(p.g, w2.gm) AS d FROM _jj_parts p
                                      WHERE ST_DWithin(p.g, w2.gm, coalesce(jj_setting('distance_search_max_m')::float8, 50000))
                                      ORDER BY p.g <-> w2.gm LIMIT 1) nn ON true) s
                            WHERE w.id = s.id""", (ids[i:i + step],))
                done = min(i + step, len(ids))
                print(f"  {cat} distance: {done:,} / {len(ids):,}  ({done / max(time.time() - t0, .01):,.0f}/s)", flush=True)
            conn.execute("DROP TABLE IF EXISTS _jj_parts")
        print(conn.execute(
            """SELECT count(*) FILTER (WHERE river_dist_m IS NOT NULL) AS with_river_distance,
                      count(*) FILTER (WHERE canal_dist_m IS NOT NULL) AS with_canal_distance,
                      count(*) FILTER (WHERE road_dist_m IS NOT NULL) AS with_road_distance
               FROM waterbody""").fetchone())
        return
    derive_all(conn, a.dataset, a.chunk)
    s = conn.execute(
        """SELECT count(*) AS n, count(*) FILTER (WHERE admin_assign_method = 'none') AS unassigned,
                  count(*) FILTER (WHERE admin_assign_method = 'nearest') AS nearest,
                  count(*) FILTER (WHERE cross_boundary_flag) AS cross_boundary,
                  count(*) FILTER (WHERE road_dist_m IS NOT NULL) AS with_road_distance
           FROM waterbody WHERE (%s::int IS NULL OR dataset_id = %s)""", (a.dataset, a.dataset)).fetchone()
    print(s)


if __name__ == "__main__":
    main()
