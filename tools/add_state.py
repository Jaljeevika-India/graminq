"""Add a state to the local database and build its state pack, ready to send online with
``cloud.bat state-push <State>``.

    python tools/add_state.py --state Maharashtra \\
        --villages data/raw/boundaries/mh/mh1.geojson data/raw/boundaries/mh/mh2.geojson \\
        --village-codes data/raw/boundaries/mh/mh.csv \\
        --waterbodies C:/Users/me/Downloads/wb_mh_geojson.zip \\
        --osm data/raw/osm/western-zone-latest.osm.pbf

Steps, in this order (all by default; --steps picks some; a step already done is skipped):

  ids          this state's rows get their own block of ids (10,000,000 per state), so its pack never
               collides with rows created online or with another state's pack
  boundaries   state -> district -> block (taluka / tehsil) -> village, from one village file: districts,
               blocks and the state outline are the villages merged (gaps narrower than 50 m closed, holes
               inside the state filled). Village names and Census codes come with every water body.
  osm          from a Geofabrik .osm.pbf: motorable roads (the classes of fetch_osm_roads.py) and rivers,
               canals, streams and dams (as fetch_osm.py), within 10 km of the state. Roads stay in this
               database only: the online copy keeps each water body's road distance, not the network.
  waterbodies  the NWIC / SAC file (KML, KMZ, GeoJSON or zipped Shapefile, any CRS): imported, compacted, and
               every water body placed in its village, block and district, with road / river / canal distances
  lighten      after the water bodies are placed with the full outlines: village outlines simplified as one
               coverage (shared borders stay shared, no gaps or overlaps appear), block, district and state
               outlines more (they are only drawn). Census village maps are far coarser than this.
  pack         tag the datasets with the state and build its pack (PACK_STORAGE=local: data/packs/<state id>/)

Village boundaries: DataMeet "Indian Village Boundaries" (ODbL; Maharashtra, Gujarat, Karnataka, Kerala, Odisha,
Rajasthan, Bihar, Goa, Sikkim): https://github.com/datameet/indian_village_boundaries. Any other polygon file
with a village, block and district name per village works (--village-field, --block-field, --district-field).
Data © OpenStreetMap contributors (ODbL 1.0).
"""
from __future__ import annotations

import argparse
import csv
import json
import subprocess
import sys
import time
from pathlib import Path

import geopandas as gpd
import pandas as pd
import pyogrio
import shapely
from psycopg.types.json import Jsonb
from shapely.geometry import MultiPolygon, Polygon

from common import ROOT, connect, database_url, human
from load_admin_boundaries import clean, create_dataset, log

sys.path.insert(0, str(ROOT / "backend"))

STEPS = ["ids", "boundaries", "osm", "waterbodies", "lighten", "pack"]
ID_BLOCK = 10_000_000          # ids per state (waterbody, admin_unit, layer_feature)
DATASET_BLOCK = 1_000          # dataset ids per state
CLOSE_M = 25                   # gaps between villages narrower than 2 x this are closed in merged outlines
PLACEHOLDER_CODE = "999999"     # Survey of India: "Water Body", "Reserved Forest" (no village)
LIGHTEN = {"village": 120, "block": 30, "district": 60, "state": 100}
# village: coverage simplification (about the square root of the triangle areas removed, metres; 60 halves the
# points of the DataMeet Maharashtra villages, 120 two thirds); the others: Douglas-Peucker, metres
OSM_MARGIN_M = 10_000          # roads / rivers this far outside the state still count for distances
ROAD_CLASSES = ["motorway", "motorway_link", "trunk", "trunk_link", "primary", "primary_link", "secondary",
                "secondary_link", "tertiary", "tertiary_link", "unclassified", "residential", "living_street"]
WATERWAYS = {"river": "rivers", "canal": "canals", "stream": "streams", "drain": "streams", "ditch": "streams",
             "dam": "dams", "weir": "dams"}


def step(title: str) -> float:
    print(f"\n== {title}", flush=True)
    return time.time()


def utm_srid(lon: float, lat: float) -> int:
    return (32700 if lat < 0 else 32600) + min(max(int((lon + 180) // 6) + 1, 1), 60)


def state_unit(conn, state: str) -> dict | None:
    return conn.execute("SELECT id, name, ST_AsBinary(geom) AS wkb FROM admin_unit WHERE level = 'state' "
                        "AND lower(name) = lower(%s)", (state,)).fetchone()


# ---------------------------------------------------------------------------
def reserve_ids(conn, state: str) -> None:
    t0 = step("ids")
    if state_unit(conn, state):
        print("  the state is already in the database: its ids were reserved when it was added")
        return
    top = 0
    for t in ("waterbody", "admin_unit", "layer_feature"):
        top = max(top, conn.execute(f"SELECT greatest(coalesce(max(id), 0), (SELECT last_value FROM {t}_id_seq)) AS m "
                                    f"FROM {t}").fetchone()["m"])
    block = int(top // ID_BLOCK) + 1
    for t in ("waterbody", "admin_unit", "layer_feature"):
        conn.execute(f"SELECT setval('{t}_id_seq', greatest(%s, (SELECT last_value FROM {t}_id_seq)))", (block * ID_BLOCK,))
    conn.execute("SELECT setval('dataset_id_seq', greatest(%s, (SELECT last_value FROM dataset_id_seq)))",
                 (block * DATASET_BLOCK,))
    conn.commit()
    print(f"  ids from {block * ID_BLOCK:,} (datasets from {block * DATASET_BLOCK:,})  [{time.time() - t0:.0f} s]")


# ---------------------------------------------------------------------------
def _close(g, metres: float):
    """Merge touching parts and close gaps narrower than 2 x metres (geometry in metres)."""
    return shapely.buffer(shapely.buffer(g, metres, quad_segs=2), -metres, quad_segs=2)


def _no_holes(g):
    parts = g.geoms if isinstance(g, MultiPolygon) else [g]
    return MultiPolygon([Polygon(p.exterior) for p in parts if isinstance(p, Polygon) and not p.is_empty])


def load_boundaries(conn, a) -> None:
    t0 = step("boundaries")
    if state_unit(conn, a.state):
        print(f"  {a.state} is already in the database")
        return
    v = pd.concat([pyogrio.read_dataframe(f) for f in a.villages], ignore_index=True)
    v = gpd.GeoDataFrame(v, geometry="geometry", crs=v.crs or "EPSG:4326").to_crs(4326)
    print(f"  {human(len(v))} villages in {len(a.villages)} file(s)")
    v["geometry"] = shapely.make_valid(v.geometry.values)
    v = v[~v.geometry.is_empty & v.geometry.notna()].copy()
    a.block_fields = [f.strip() for f in a.block_field.split(",") if f.strip()]
    for f in (a.district_field, a.village_field, *a.block_fields):
        v[f] = v[f].fillna("").astype(str).str.strip()
    v["jj_block"] = v[a.block_fields[0]]
    for f in a.block_fields[1:]:
        v["jj_block"] = v["jj_block"].where(v["jj_block"] != "", v[f])
    a.block_field = "jj_block"
    names = {}
    if a.village_codes:                              # Census 2011 codes and names (DataMeet's <state>.csv)
        with open(a.village_codes, encoding="utf8") as fh:
            for r in csv.DictReader(fh):
                names[str(r.get("CEN_2001", "")).strip()] = (r.get("village_code_2011"), r.get("village_name_2011"))
    # a Shapefile gives missing codes as NaN / None (GeoJSON as null): all of them mean "no code"
    code_2001 = (v[a.code_field].map(lambda x: "" if x is None or (isinstance(x, float) and x != x) else str(x).strip())
                 if a.code_field in v else pd.Series("", index=v.index))
    v["jj_code"] = [names.get(c, (None, None))[0] or (c or None) for c in code_2001]
    v["jj_name"] = [n or (names.get(c, (None, None))[1] or "").strip() or f"Unnamed village ({c or 'no code'})"
                  for n, c in zip(v[a.village_field], code_2001)]
    # Survey of India maps draw large reservoirs and reserved forests as their own units (code 999999): not villages
    placeholder = v["jj_code"].astype(str).eq(PLACEHOLDER_CODE)
    v.loc[placeholder, "jj_name"] = v.loc[placeholder, "jj_name"] + " (no village)"
    v.loc[placeholder, "jj_code"] = None
    # pandas 3 stores None in a text column as NaN: keep this column as objects so "no code" stays None
    v["jj_code"] = pd.Series([c if isinstance(c, str) and c else None for c in v["jj_code"]], index=v.index, dtype=object)
    print(f"  Census 2011 codes for {human(int(sum(1 for c in code_2001 if c in names)))} villages; "
          f"{human(int((v[a.village_field] == '').sum()))} without a name in the file")

    c = v.geometry.union_all().centroid
    metric = utm_srid(c.x, c.y)
    vm = v.to_crs(metric)
    blocks = vm.dissolve(by=[a.district_field, a.block_field], as_index=False)[[a.district_field, a.block_field, "geometry"]]
    blocks["geometry"] = _close(blocks.geometry.values, CLOSE_M)
    districts = blocks.dissolve(by=a.district_field, as_index=False)[[a.district_field, "geometry"]]
    districts["geometry"] = _close(districts.geometry.values, CLOSE_M)
    state_geom = _no_holes(_close(shapely.union_all(districts.geometry.values), CLOSE_M))
    to4326 = lambda g: gpd.GeoSeries(g, crs=metric).to_crs(4326).values      # noqa: E731
    blocks["geometry"], districts["geometry"] = to4326(blocks.geometry.values), to4326(districts.geometry.values)
    state_geom = to4326([state_geom])[0]
    print(f"  merged: {len(districts)} districts, {len(blocks)} blocks  [{time.time() - t0:.0f} s]")

    with conn.transaction():                         # all or nothing: a rerun starts again
        ds = create_dataset(conn, f"{a.state} administrative boundaries (state, district, block, village)", "village",
                            a.boundary_source, ", ".join(Path(f).name for f in a.villages),
                            {"explicit_hierarchy": True, "levels": ["state", "districts", "blocks", "villages"],
                             "derived": "districts, blocks and the state outline are the villages merged",
                             "license": a.boundary_license})
        conn.execute("UPDATE dataset SET license = %s WHERE id = %s", (a.boundary_license, ds))
        repaired = 0

        def insert(level, name, code, props, geom, parent, st, di, bl):
            nonlocal repaired
            g, rep = clean(geom)
            repaired += rep
            if g is None:
                log(conn, ds, "error", f"{level} has no usable polygon geometry; skipped", name)
                return None
            return conn.execute(
                """INSERT INTO admin_unit (dataset_id, level, name, code, parent_id, state_id, district_id, block_id,
                                           original_attributes, geom)
                   VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, ST_GeomFromWKB(%s, 4326)) RETURNING id""",
                (ds, level, name, code, parent, st, di, bl, Jsonb(props), shapely.to_wkb(g))).fetchone()["id"]

        sid = insert("state", a.state, None, {"source": "villages merged"}, state_geom, None, None, None, None)
        did = {r[a.district_field]: insert("district", r[a.district_field] or "Unnamed district", None,
                                           {a.district_field: r[a.district_field]}, r.geometry, sid, sid, None, None)
               for _, r in districts.iterrows()}
        bid = {(r[a.district_field], r[a.block_field]): insert(
                   "block", r[a.block_field] or "Unnamed block", None,
                   {a.district_field: r[a.district_field], a.block_field: r[a.block_field]}, r.geometry,
                   did[r[a.district_field]], sid, did[r[a.district_field]], None)
               for _, r in blocks.iterrows()}
        # a village keeps its naming and hierarchy fields (Survey of India files carry 60 census columns more)
        cols = [c for c in v.columns if c not in ("geometry", "jj_code", "jj_name", "jj_block")]
        wanted = ([f.strip() for f in a.keep_fields.split(",")] if a.keep_fields else
                  [a.village_field, *a.block_fields, a.district_field, a.code_field, *a.extra_fields.split(",")])
        keep = [c for c in cols if c in wanted]
        n = 0
        with conn.cursor().copy("COPY admin_unit (dataset_id, level, name, code, parent_id, state_id, district_id, block_id, "
                                "original_attributes, geom) FROM STDIN") as cp:
            for r in v.itertuples(index=False):
                row = r._asdict()
                g, rep = clean(row["geometry"])
                repaired += rep
                if g is None:
                    continue
                d, b = row[a.district_field], row[a.block_field]
                props = {k: (None if (isinstance(row[k], float) and row[k] != row[k]) else row[k]) for k in keep}
                code = row["jj_code"] if isinstance(row["jj_code"], str) and row["jj_code"] else None
                if code:
                    props["census_code"] = code
                cp.write_row((ds, "village", row["jj_name"], code, bid.get((d, b)), sid, did.get(d), bid.get((d, b)),
                              json.dumps(props, ensure_ascii=False, default=str),
                              shapely.to_wkb(shapely.set_srid(g, 4326), hex=True, include_srid=True)))
                n += 1
        conn.execute("SELECT jj_link_admin_units(%s)", (ds,))
        conn.execute("""UPDATE dataset SET status = 'processed', processed_at = now(),
                               feature_count = (SELECT count(*) FROM admin_unit WHERE dataset_id = %s) WHERE id = %s""", (ds, ds))
        log(conn, ds, "info", f"{a.state}: {len(did)} districts, {len(bid)} blocks, {n} villages; {repaired} geometries repaired")
        conn.execute("SELECT jj_tag_states()")
    print(f"  dataset {ds}: state {sid}, {len(did)} districts, {len(bid)} blocks, {human(n)} villages "
          f"({repaired} repaired)  [{time.time() - t0:.0f} s]")


# ---------------------------------------------------------------------------
def _layer_exists(conn, name: str) -> bool:
    return bool(conn.execute("SELECT 1 FROM dataset WHERE name = %s AND status <> 'deleted'", (name,)).fetchone())


def _tags(other: str | None) -> dict:
    out = {}
    for part in (other or "").split('","'):
        if "=>" in part:
            k, _, val = part.partition("=>")
            out[k.strip('"')] = val.strip('"')
    return out


def osm_layers(conn, a) -> None:
    t0 = step("osm")
    su = state_unit(conn, a.state)
    if not su:
        raise SystemExit("Load the boundaries first (--steps boundaries)")
    outline = shapely.from_wkb(bytes(su["wkb"]))
    c = outline.centroid
    metric = utm_srid(c.x, c.y)
    area = gpd.GeoSeries([outline], crs=4326).to_crs(metric).buffer(OSM_MARGIN_M).to_crs(4326).iloc[0]
    area = shapely.simplify(area, 0.005)
    out = Path(a.work_dir) / a.state.lower().replace(" ", "_")
    out.mkdir(parents=True, exist_ok=True)
    py = [sys.executable, str(ROOT / "tools" / "import_dataset.py")]

    road_name = f"OSM roads ({a.state})"
    if _layer_exists(conn, road_name):
        print(f"  {road_name}: already loaded")
    else:
        where = "highway IN (" + ", ".join(f"'{c}'" for c in ROAD_CLASSES) + ")"
        roads = pyogrio.read_dataframe(a.osm, layer="lines", where=where, columns=["osm_id", "name", "highway"],
                                       mask=area)
        f = out / "roads.geojson"
        pyogrio.write_dataframe(roads, f, driver="GeoJSON")
        print(f"  roads: {human(len(roads))} ways  [{time.time() - t0:.0f} s]", flush=True)
        subprocess.run(py + [str(f), "--category", "road", "--name", road_name, "--source", "OpenStreetMap contributors",
                             "--license", "ODbL 1.0", "--name-field", "name", "--class-field", "highway",
                             "--id-field", "osm_id", "--skip-derive"], check=True)

    water_dir = out / "osm_water"
    if _layer_exists(conn, f"OSM rivers ({a.state})"):
        print("  rivers, canals, streams, dams: already loaded")
    else:
        water_dir.mkdir(exist_ok=True)
        lines = pyogrio.read_dataframe(
            a.osm, layer="lines", columns=["osm_id", "name", "waterway", "other_tags"], mask=area,
            where="waterway IN (" + ", ".join(f"'{w}'" for w in WATERWAYS) + ") "
                  "OR other_tags LIKE '%\"man_made\"=>\"dam\"%'")
        lines["waterway"] = [w if w in WATERWAYS else ("dam" if _tags(o).get("man_made") == "dam" else None)
                             for w, o in zip(lines["waterway"], lines["other_tags"])]
        pts = pyogrio.read_dataframe(a.osm, layer="points", columns=["osm_id", "name", "man_made", "other_tags"],
                                     where="man_made = 'dam' OR other_tags LIKE '%\"waterway\"=>\"dam\"%' "
                                           "OR other_tags LIKE '%\"waterway\"=>\"weir\"%'", mask=area)
        pts["waterway"] = [_tags(o).get("waterway") or "dam" for o in pts["other_tags"]]
        for stem in sorted(set(WATERWAYS.values())):
            parts = [df[df["waterway"].map(lambda w: WATERWAYS.get(w) == stem)][["osm_id", "name", "waterway", "geometry"]]
                     for df in ((lines, pts) if stem == "dams" else (lines,))]
            g = gpd.GeoDataFrame(pd.concat(parts, ignore_index=True), geometry="geometry", crs=4326)
            pyogrio.write_dataframe(g, water_dir / f"{stem}.geojson", driver="GeoJSON")
            print(f"  {stem}: {human(len(g))}", flush=True)
        subprocess.run([sys.executable, str(ROOT / "tools" / "load_osm_water.py"), "--dir", str(water_dir),
                        "--region", a.state, "--skip-derive"], check=True)
    conn.execute("SELECT jj_tag_states()")
    conn.commit()
    print(f"  [{time.time() - t0:.0f} s]")


# ---------------------------------------------------------------------------
def load_waterbodies(conn, a) -> None:
    t0 = step("waterbodies")
    name = a.wb_name or f"NWIC {a.state} Water Bodies"
    if _layer_exists(conn, name):
        print(f"  {name}: already loaded")
        return
    cmd = [sys.executable, str(ROOT / "tools" / "import_dataset.py"), str(a.waterbodies), "--category", "waterbody",
           "--name", name, "--source", a.wb_source or f"NWIC / SAC Hydrological Layer ({Path(a.waterbodies).stem})",
           "--source-agency", "Space Applications Centre (SAC), ISRO", "--id-field", a.id_field,
           "--type-field", a.type_field, "--area-field", a.area_field, "--lat-field", a.lat_field,
           "--lon-field", a.lon_field]
    if a.name_field:
        cmd += ["--name-field", a.name_field]
    subprocess.run(cmd, check=True)
    conn.execute("SELECT jj_tag_states()")
    conn.commit()
    print(f"  [{time.time() - t0:.0f} s]")


# ---------------------------------------------------------------------------
def lighten(conn, a) -> None:
    t0 = step("lighten")
    su = state_unit(conn, a.state)
    ds = conn.execute("""SELECT id, metadata FROM dataset WHERE category = 'admin' AND state_unit_id = %s
                         AND status <> 'deleted' ORDER BY id LIMIT 1""", (su["id"],)).fetchone() if su else None
    if not ds:
        raise SystemExit("Load the boundaries first (--steps boundaries)")
    if (ds["metadata"] or {}).get("lightened"):
        print("  already done")
        return
    c = shapely.from_wkb(bytes(su["wkb"])).centroid
    metric = utm_srid(c.x, c.y)
    before = conn.execute("SELECT sum(ST_NPoints(geom)) AS n FROM admin_unit WHERE dataset_id = %s", (ds["id"],)).fetchone()["n"]
    with conn.transaction():
        conn.execute("CREATE TEMP TABLE _jj_light (id integer PRIMARY KEY, g bytea) ON COMMIT DROP")
        for level, tol in LIGHTEN.items():
            rows = conn.execute("SELECT id, ST_AsBinary(geom) AS g FROM admin_unit WHERE dataset_id = %s AND level = %s "
                                "ORDER BY id", (ds["id"], level)).fetchall()
            if not rows:
                continue
            g = gpd.GeoSeries(shapely.from_wkb([bytes(r["g"]) for r in rows]), crs=4326).to_crs(metric).values
            if level == "village":
                out = shapely.coverage_simplify(g, tol)
            else:
                out = shapely.simplify(g, tol, preserve_topology=True)
            out = shapely.make_valid(out)
            out = gpd.GeoSeries(out, crs=metric).to_crs(4326).values
            keep = [(r["id"], shapely.to_wkb(o)) for r, o in zip(rows, out)
                    if o is not None and not o.is_empty and o.geom_type in ("Polygon", "MultiPolygon")]
            with conn.cursor().copy("COPY _jj_light (id, g) FROM STDIN") as cp:
                for row in keep:
                    cp.write_row(row)
            print(f"  {level}: {len(keep):,} of {len(rows):,} outlines simplified", flush=True)
        conn.execute("""UPDATE admin_unit u SET geom = ST_Multi(ST_SetSRID(ST_GeomFromWKB(l.g), 4326))
                        FROM _jj_light l WHERE u.id = l.id""")
        conn.execute("SELECT jj_link_admin_units(%s)", (ds["id"],))
        conn.execute("UPDATE dataset SET metadata = coalesce(metadata, '{}') || jsonb_build_object('lightened', %s::jsonb) "
                     "WHERE id = %s", (json.dumps(LIGHTEN), ds["id"]))
    after = conn.execute("SELECT sum(ST_NPoints(geom)) AS n FROM admin_unit WHERE dataset_id = %s", (ds["id"],)).fetchone()["n"]
    print(f"  outline points {before:,} -> {after:,}  [{time.time() - t0:.0f} s]")


# ---------------------------------------------------------------------------
def build_pack(conn, a) -> None:
    t0 = step("pack")
    su = state_unit(conn, a.state)
    if not su:
        raise SystemExit(f"{a.state} is not in the database")
    conn.execute("SELECT jj_tag_states()")
    conn.commit()
    from app.services import packs
    while True:
        r = packs.build_step(su["id"])
        print("  " + r.get("message", ""), flush=True)
        if r.get("done"):
            break
        if r.get("busy"):
            time.sleep(2)
    print(f"  [{time.time() - t0:.0f} s]  next: cloud.bat state-push {a.state}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--state", required=True)
    ap.add_argument("--steps", default=",".join(STEPS), help="comma list of " + ", ".join(STEPS))
    ap.add_argument("--villages", nargs="+", help="village polygon file(s)")
    ap.add_argument("--village-field", default="NAME")
    ap.add_argument("--block-field", default="SUB_DIST",
                    help="comma list: the first non-empty value counts (e.g. block,subdistric)")
    ap.add_argument("--district-field", default="DISTRICT")
    ap.add_argument("--code-field", default="CEN_2001")
    ap.add_argument("--village-codes", help="DataMeet <state>.csv: Census 2011 village codes and names")
    ap.add_argument("--keep-fields", help="village attributes to keep (comma list; default: the name, code, block "
                                          "and district fields and --extra-fields)")
    ap.add_argument("--extra-fields", default="TYPE,STATE,vlcode,bkcode,subdistric,sdcode,dtcode,stcode,block,district",
                    help="also kept when present")
    ap.add_argument("--boundary-source", default="DataMeet Indian Village Boundaries (Census villages)")
    ap.add_argument("--boundary-license", default="ODbL 1.0")
    ap.add_argument("--waterbodies", help="NWIC / SAC water bodies file")
    ap.add_argument("--wb-name")
    ap.add_argument("--wb-source")
    ap.add_argument("--id-field", default="id")
    ap.add_argument("--type-field", default="l4type")
    ap.add_argument("--area-field", default="area_ha")
    ap.add_argument("--name-field", default="wetname")
    ap.add_argument("--lat-field", default="lat")
    ap.add_argument("--lon-field", default="long")
    ap.add_argument("--osm", help="Geofabrik .osm.pbf covering the state (e.g. india/western-zone-latest.osm.pbf)")
    ap.add_argument("--work-dir", default=str(ROOT / "data" / "raw" / "states"))
    ap.add_argument("--database-url")
    a = ap.parse_args()
    steps = [s.strip() for s in a.steps.split(",") if s.strip()]
    if unknown := set(steps) - set(STEPS):
        ap.error(f"unknown steps: {', '.join(sorted(unknown))}")
    conn = connect(database_url(a.database_url))
    t0 = time.time()
    if "ids" in steps:
        reserve_ids(conn, a.state)
    if "boundaries" in steps:
        if not a.villages:
            ap.error("--villages is needed for the boundaries step")
        load_boundaries(conn, a)
    if "osm" in steps:
        if not a.osm:
            ap.error("--osm is needed for the osm step")
        osm_layers(conn, a)
    if "waterbodies" in steps:
        if not a.waterbodies:
            ap.error("--waterbodies is needed for the waterbodies step")
        load_waterbodies(conn, a)
    if "lighten" in steps:
        lighten(conn, a)
    if "pack" in steps:
        build_pack(conn, a)
    print(f"\nDone in {(time.time() - t0) / 60:.1f} min")


if __name__ == "__main__":
    main()
