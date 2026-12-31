"""Cut the all-India gram panchayat boundaries (LGD / Bharatmaps) down to the states you hold, one polygon per panchayat.

Source: the "panchayats" release of github.com/ramSeraph/indian_admin_boundaries, file LGD_panchayats.parquet (about 435 MB,
CC0 1.0: credit the Local Government Directory / Bharatmaps and DataMeet). Download it into a folder of its own, then:

    python tools/prepare_lgd_panchayats.py --file D:/data/LGD_panchayats.parquet --out D:/data/panchayats_6_states.gpkg \
           --states "Bihar,Maharashtra,Telangana,Madhya Pradesh,Andhra Pradesh,West Bengal"
    python tools/load_admin_boundaries.py --file D:/data/panchayats_6_states.gpkg --level panchayat \
           --name-field name --code-field code --name "Gram panchayats (LGD)" \
           --source "Local Government Directory / Bharatmaps gram panchayat boundaries, via github.com/ramSeraph/indian_admin_boundaries (CC0 1.0)"
    python tools/assign_panchayats.py

What this does to the file, and why:
  * rows without an LGD code are left out: they are towns and municipal areas (the file puts their name in another column),
    not gram panchayats;
  * a panchayat that the file holds as several rows (islands, detached parts) becomes one (multi)polygon, so it is counted once;
  * names that are in capitals ("RAMPUR KALAN") are written as names ("Rampur Kalan"); the original is kept in `source_name`.
Block / district / state are not taken from the file: the loader works them out from where each panchayat lies, as for villages.
"""
from __future__ import annotations

import argparse
import re
from pathlib import Path

import geopandas as gpd
import pyarrow.parquet as pq
import shapely

COLS = ["stname", "dtname", "sdtname", "blkname", "gpcode", "gpname", "geometry"]


def nice(name: str) -> str:
    """CAPITALS to Name Case, leaving anything already in mixed case alone (apostrophes do not start a word)."""
    name = re.sub(r"\s+", " ", (name or "").strip())
    if not name or not name.isupper():
        return name
    return re.sub(r"(^|[\s(/\-.])([a-z])", lambda m: m.group(1) + m.group(2).upper(), name.lower())


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--file", type=Path, required=True, help="LGD_panchayats.parquet")
    ap.add_argument("--out", type=Path, required=True, help="GeoPackage to write")
    ap.add_argument("--states", required=True, help="comma list of state names, any case (as in the file: e.g. 'West Bengal')")
    a = ap.parse_args()

    wanted = [s.strip().upper() for s in a.states.split(",") if s.strip()]
    have = set(pq.read_table(a.file, columns=["stname"]).column("stname").to_pylist())
    missing = [s for s in wanted if s not in have]
    if missing:
        raise SystemExit(f"Not in the file: {', '.join(missing)}. The file has: {', '.join(sorted(h for h in have if h))}")
    df = pq.read_table(a.file, columns=COLS, filters=[("stname", "in", wanted)]).to_pandas()
    print(f"{len(df):,} rows for {len(wanted)} states")

    code = df["gpcode"].fillna("").astype(str).str.strip()
    named = (code != "") & (code != "0") & (df["gpname"].fillna("").str.strip() != "")
    print(f"  left out: {int((~named).sum()):,} rows without an LGD code or name (towns, municipal areas)")
    df, code = df[named].copy(), code[named]
    df["geometry"] = shapely.make_valid(shapely.from_wkb(df["geometry"].to_numpy()))
    df["code"] = code
    df["key"] = df["stname"].astype(str) + "|" + code

    parts = df.groupby("key", sort=False)
    first = parts.first()
    n_parts = parts.size()
    geoms = parts["geometry"].apply(lambda g: g.iloc[0] if len(g) == 1 else shapely.union_all(g.to_numpy()))
    out = gpd.GeoDataFrame({
        "name": [nice(n) for n in first["gpname"]],
        "source_name": first["gpname"].to_numpy(),
        "code": first["code"].to_numpy(),
        "state": first["stname"].to_numpy(),
        "district": first["dtname"].to_numpy(),
        "subdistrict": first["sdtname"].to_numpy(),
        "block": first["blkname"].to_numpy(),
        "parts": n_parts.to_numpy(),
        "geometry": geoms.to_numpy(),
    }, crs="EPSG:4326")
    out = out[~out.geometry.is_empty & out.geometry.notna()]
    print(f"  {len(df):,} rows -> {len(out):,} panchayats ({int((out['parts'] > 1).sum()):,} had several parts, merged)")
    print(out.groupby("state").size().to_string())

    a.out.parent.mkdir(parents=True, exist_ok=True)
    out.to_file(a.out, driver="GPKG", layer="panchayats")
    print(f"Wrote {a.out}")


if __name__ == "__main__":
    main()
