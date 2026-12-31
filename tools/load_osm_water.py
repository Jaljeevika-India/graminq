"""Load the OpenStreetMap water layers downloaded by fetch_osm.py, then
recompute every water body's distance to the nearest river and canal.

    python tools/fetch_osm.py --kind water --state Bihar --out-dir data/raw/osm_water
    python tools/load_osm_water.py --dir data/raw/osm_water --region Bihar

Each file becomes its own layer (Rivers, Canals, Streams, Dams) with source
"OpenStreetMap contributors" (ODbL 1.0). A layer whose name already exists is
skipped: delete it in Admin → Datasets first to reload it.
"""
from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

from common import connect, database_url

HERE = Path(__file__).resolve().parent
LAYERS = [  # file, category, label
    ("rivers", "river", "Rivers"),
    ("canals", "canal", "Canals"),
    ("streams", "stream", "Streams & drains"),
    ("dams", "dam", "Dams & weirs"),
]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dir", default="data/raw/osm_water")
    ap.add_argument("--region", default="Bihar", help="used in the layer names")
    ap.add_argument("--skip-derive", action="store_true", help="do not recompute river/canal distances")
    ap.add_argument("--database-url")
    a = ap.parse_args()
    d = Path(a.dir)
    conn = connect(database_url(a.database_url))
    loaded = 0
    for stem, category, label in LAYERS:
        f = d / f"{stem}.geojson"
        name = f"OSM {label.lower()} ({a.region})"
        if not f.exists():
            print(f"- {f} not found, skipped")
            continue
        if conn.execute("SELECT 1 FROM dataset WHERE name = %s AND status <> 'deleted'", (name,)).fetchone():
            print(f"- '{name}' already loaded, skipped (delete it in Admin to reload)")
            continue
        print(f"+ loading {f} as '{name}' ({category})", flush=True)
        cmd = [sys.executable, str(HERE / "import_dataset.py"), str(f), "--category", category, "--name", name,
               "--source", "OpenStreetMap contributors", "--source-url", "https://www.openstreetmap.org/copyright",
               "--license", "ODbL 1.0", "--id-field", "osm_id", "--name-field", "name", "--class-field", "waterway",
               "--skip-derive"]
        if a.database_url:
            cmd += ["--database-url", a.database_url]
        subprocess.run(cmd, check=True)
        loaded += 1
    if loaded and not a.skip_derive:
        print("+ recomputing river / canal distances for all water bodies ...", flush=True)
        cmd = [sys.executable, str(HERE / "compute_derived.py"), "--distances", "river,canal"]
        if a.database_url:
            cmd += ["--database-url", a.database_url]
        subprocess.run(cmd, check=True)
    print(f"Done: {loaded} layer(s) loaded.")


if __name__ == "__main__":
    main()
