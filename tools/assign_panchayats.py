"""Give every water body its gram panchayat (and the share of its area in each panchayat it crosses).

Run after loading a panchayat layer (tools/load_admin_boundaries.py --level panchayat, or Data Upload). It does the
panchayat part of the full recompute and nothing else, so it does not redo the road / river / canal distances, which are
the slow part of tools/compute_derived.py on a database that holds the road network.

    python tools/assign_panchayats.py                  # every water body
    python tools/assign_panchayats.py --dataset 3      # one dataset
    python tools/assign_panchayats.py --chunk 3000     # water bodies per step (default 3000)

Afterwards the Dashboard's summary is out of date and rebuilds itself when the Dashboard is next opened
(Admin, GIS settings, "Rebuild summary now" does it at once; or  SELECT jj_refresh_admin_summary();).
"""
from __future__ import annotations

import argparse
import time

from common import connect, database_url, human


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dataset", type=int)
    ap.add_argument("--chunk", type=int, default=3000)
    ap.add_argument("--database-url")
    a = ap.parse_args()
    conn = connect(database_url(a.database_url))

    n_units = conn.execute("""SELECT count(*) AS n FROM admin_unit u JOIN dataset d ON d.id = u.dataset_id
                              WHERE u.level = 'panchayat' AND d.is_active AND d.status <> 'deleted'""").fetchone()["n"]
    if not n_units:
        raise SystemExit("No gram panchayat boundaries are loaded: load them first (see this file's header).")
    ids = [r["id"] for r in conn.execute(
        "SELECT id FROM waterbody WHERE (%s::int IS NULL OR dataset_id = %s) ORDER BY id", (a.dataset, a.dataset)).fetchall()]
    print(f"{human(len(ids))} water bodies, {human(n_units)} panchayats", flush=True)

    t0, changed = time.time(), 0
    for i in range(0, len(ids), a.chunk):
        changed += conn.execute("SELECT jj_assign_panchayats(%s) AS n", (ids[i:i + a.chunk],)).fetchone()["n"]
        done = min(i + a.chunk, len(ids))
        if (i // a.chunk) % 10 == 0 or done == len(ids):
            rate = done / max(time.time() - t0, 1e-9)
            print(f"  {human(done)} / {human(len(ids))}  ({human(changed)} changed)  "
                  f"{rate:,.0f}/s  about {(len(ids) - done) / max(rate, 1e-9) / 60:.0f} min left", flush=True)

    r = conn.execute("""SELECT count(*) AS n, count(calc_panchayat_id) AS with_gp, count(*) FILTER (WHERE cross_panchayat) AS crossing
                        FROM waterbody WHERE (%s::int IS NULL OR dataset_id = %s)""", (a.dataset, a.dataset)).fetchone()
    print(f"Done in {time.time() - t0:.0f} s: {human(r['with_gp'])} of {human(r['n'])} water bodies are in a panchayat, "
          f"{human(r['crossing'])} cross a panchayat boundary.")


if __name__ == "__main__":
    main()
