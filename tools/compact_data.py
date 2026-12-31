"""Compact every dataset already in the database (or one): simplify outlines within
app_setting.compact_tolerance_m (0.5 m by default; admin boundaries untouched) and move
repeated attributes out of the rows. New uploads are compacted automatically; run this
once for data imported before compaction existed, or for a very large browser upload.

    python tools/compact_data.py              # all datasets, then VACUUM
    python tools/compact_data.py --dataset 2
"""
from __future__ import annotations

import argparse
import time

from common import connect, database_url


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dataset", type=int)
    ap.add_argument("--no-vacuum", action="store_true")
    ap.add_argument("--database-url")
    a = ap.parse_args()
    conn = connect(database_url(a.database_url))
    before = conn.execute("SELECT pg_database_size(current_database()) / 1e6 AS mb").fetchone()["mb"]
    rows = conn.execute(
        """SELECT id, name, category, feature_count FROM dataset
           WHERE status <> 'deleted' AND category <> 'admin' AND (%s::int IS NULL OR id = %s) ORDER BY id""",
        (a.dataset, a.dataset)).fetchall()
    for d in rows:
        t0 = time.time()
        r = conn.execute("SELECT jj_compact_dataset(%s) AS r", (d["id"],)).fetchone()["r"]
        if r.get("skipped"):
            continue
        print(f"{d['name']} ({d['feature_count']:,}): {r['bytes_before'] / 1e6:,.1f} -> {r['bytes_after'] / 1e6:,.1f} MB"
              f" in {time.time() - t0:,.0f} s; stored once: {', '.join(r['constant_attributes']) or 'none'}", flush=True)
    if not a.no_vacuum:
        print("reclaiming space (VACUUM FULL) ...", flush=True)
        for t in ("waterbody", "layer_feature", "dataset"):
            conn.execute(f"VACUUM (FULL, ANALYZE) {t}")
    if rows and conn.execute("SELECT 1 FROM dataset WHERE category = 'waterbody' AND id = ANY(%s)",
                             ([d["id"] for d in rows],)).fetchone():
        conn.execute("SELECT jj_refresh_grid()")
    after = conn.execute("SELECT pg_database_size(current_database()) / 1e6 AS mb").fetchone()["mb"]
    print(f"Database: {before:,.0f} MB -> {after:,.0f} MB")


if __name__ == "__main__":
    main()
