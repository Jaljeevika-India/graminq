"""Load administrative boundaries into PostGIS.

Two modes:

1. Hierarchical TopoJSON (the Bihar Waterbody Atlas format):
       objects.state     {s: name}
       objects.districts {d: district}
       objects.blocks    {d: district, b: block}
       objects.villages  {v: village, i: <block index>, c: census 2011 code}

       python tools/load_admin_boundaries.py --topojson sample_data/bihar_admin_boundaries.topojson
       python tools/load_admin_boundaries.py --atlas-html path/to/bihar_waterbody_atlas.html \
              --save-topojson sample_data/bihar_admin_boundaries.topojson

2. Any vector file, one level at a time (hierarchy inferred spatially):
       python tools/load_admin_boundaries.py --file panchayats.shp.zip --level panchayat \
              --name-field GP_NAME --code-field LGD_CODE --name "Bihar Gram Panchayats"

After loading, run  python tools/compute_derived.py  so water bodies are
(re)assigned to the new units.
"""
from __future__ import annotations

import argparse
import json
import re
import time
from pathlib import Path

import shapely
from psycopg.types.json import Jsonb
from shapely.geometry import MultiPolygon, Polygon, shape

from common import connect, database_url, human

# ---------------------------------------------------------------------------
# TopoJSON decoding
# ---------------------------------------------------------------------------


def decode_arcs(topo: dict) -> list[list[tuple[float, float]]]:
    t = topo.get("transform")
    out = []
    for arc in topo["arcs"]:
        pts, x, y = [], 0, 0
        for p in arc:
            if t:
                x += p[0]
                y += p[1]
                pts.append((x * t["scale"][0] + t["translate"][0], y * t["scale"][1] + t["translate"][1]))
            else:
                pts.append((p[0], p[1]))
        out.append(pts)
    return out


def _ring(arcs, idxs):
    pts: list = []
    for i in idxs:
        a = arcs[i] if i >= 0 else list(reversed(arcs[~i]))
        pts.extend(a if not pts else a[1:])
    if pts and pts[0] != pts[-1]:
        pts.append(pts[0])
    return pts


def to_shape(arcs, g):
    if g["type"] == "Polygon":
        rings = [_ring(arcs, r) for r in g["arcs"]]
        polys = [Polygon(rings[0], rings[1:])] if rings and len(rings[0]) >= 4 else []
    elif g["type"] == "MultiPolygon":
        polys = []
        for p in g["arcs"]:
            rings = [_ring(arcs, r) for r in p]
            if rings and len(rings[0]) >= 4:
                polys.append(Polygon(rings[0], rings[1:]))
    else:
        return None
    return MultiPolygon(polys) if polys else None


def clean(geom):
    """Validate/repair with GEOS make_valid; keep polygonal parts only."""
    if geom is None or geom.is_empty:
        return None, False
    repaired = False
    if not geom.is_valid:
        repaired = True
        geom = shapely.make_valid(geom)
        if geom.geom_type == "GeometryCollection":
            geom = MultiPolygon([g for g in geom.geoms if g.geom_type == "Polygon"]
                                + [p for g in geom.geoms if g.geom_type == "MultiPolygon" for p in g.geoms])
        if geom.is_empty or not geom.is_valid:
            geom = geom.buffer(0)
    if geom.geom_type == "Polygon":
        geom = MultiPolygon([geom])
    if geom.geom_type != "MultiPolygon" or geom.is_empty:
        return None, repaired
    return geom, repaired


def extract_topojson_from_atlas(html_path: Path) -> dict:
    s = html_path.read_text(encoding="utf8")
    m = re.search(r'<script[^>]*id="admin-data"[^>]*>', s)
    if not m:
        raise SystemExit("No <script id=\"admin-data\"> TopoJSON found in the HTML file")
    end = s.index("</script>", m.end())
    return json.loads(s[m.end():end])


# ---------------------------------------------------------------------------
def create_dataset(conn, name, level, source, file_name, metadata) -> int:
    return conn.execute(
        """INSERT INTO dataset (name, category, admin_level, source, file_name, file_format, original_crs,
                                geometry_types, status, metadata)
           VALUES (%s, 'admin', %s, %s, %s, %s, 'EPSG:4326', ARRAY['MULTIPOLYGON'], 'importing', %s) RETURNING id""",
        (name, level, source, file_name, Path(file_name).suffix.lstrip(".") or None, Jsonb(metadata)),
    ).fetchone()["id"]


def log(conn, ds, level, msg, ref=None):
    conn.execute("INSERT INTO import_log (dataset_id, level, feature_ref, message) VALUES (%s, %s, %s, %s)",
                 (ds, level, ref, msg))


def load_hierarchical(conn, topo: dict, source: str, file_name: str) -> None:
    arcs = decode_arcs(topo)
    objs = topo["objects"]
    ds = create_dataset(conn, "Bihar administrative boundaries (state, district, block, village)", "village",
                        source, file_name, {"explicit_hierarchy": True,
                                            "levels": [k for k in ("state", "districts", "blocks", "villages") if k in objs]})
    print(f"Dataset {ds}: decoding {human(len(arcs))} arcs")
    repaired = 0

    def insert(level, name, code, props, geom, parent, st, di, bl):
        nonlocal repaired
        g, rep = clean(geom)
        if rep:
            repaired += 1
            log(conn, ds, "warning", f"{level} geometry repaired with make_valid", name)
        if g is None:
            log(conn, ds, "error", f"{level} has no usable polygon geometry; skipped", name)
            return None
        return conn.execute(
            """INSERT INTO admin_unit (dataset_id, level, name, code, parent_id, state_id, district_id, block_id,
                                       original_attributes, geom)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, ST_GeomFromWKB(%s, 4326)) RETURNING id""",
            (ds, level, name, code, parent, st, di, bl, Jsonb(props), shapely.to_wkb(g)),
        ).fetchone()["id"]

    with conn.transaction():
        state_id = None
        for g in objs.get("state", {}).get("geometries", []):
            state_id = insert("state", g["properties"].get("s", "State"), None, g["properties"],
                              to_shape(arcs, g), None, None, None, None)
        print("  state:", state_id)

        dist_ids: dict[str, int] = {}
        for g in objs["districts"]["geometries"]:
            name = g["properties"]["d"]
            dist_ids[name] = insert("district", name, None, g["properties"], to_shape(arcs, g),
                                    state_id, state_id, None, None)
        print(f"  districts: {len(dist_ids)}")

        block_ids: list[int | None] = []
        block_dist: list[int | None] = []
        for g in objs["blocks"]["geometries"]:
            p = g["properties"]
            did = dist_ids.get(p["d"])
            if did is None:
                log(conn, ds, "warning", f"block's district '{p['d']}' not found", p["b"])
            block_ids.append(insert("block", p["b"], None, p, to_shape(arcs, g), did, state_id, did, None))
            block_dist.append(did)
        print(f"  blocks: {len(block_ids)}")

        vgeoms = objs.get("villages", {}).get("geometries", [])
        t0 = time.time()
        with conn.cursor().copy(
            "COPY admin_unit (dataset_id, level, name, code, parent_id, state_id, district_id, block_id, "
            "original_attributes, geom) FROM STDIN"
        ) as cp:
            n = 0
            for g in vgeoms:
                p = g["properties"]
                geom, rep = clean(to_shape(arcs, g))
                if rep:
                    repaired += 1
                if geom is None:
                    log(conn, ds, "error", "village has no usable polygon geometry; skipped", p.get("v"))
                    continue
                bi = p.get("i")
                bid = block_ids[bi] if bi is not None and bi < len(block_ids) else None
                did = block_dist[bi] if bi is not None and bi < len(block_dist) else None
                cp.write_row((ds, "village", p.get("v") or "Unnamed", p.get("c") or None, bid, state_id, did, bid,
                              json.dumps(p, ensure_ascii=False),
                              shapely.to_wkb(shapely.set_srid(geom, 4326), hex=True, include_srid=True)))
                n += 1
        print(f"  villages: {human(n)} ({time.time() - t0:.0f}s)")

        print("  computing label points, areas, names ...")
        conn.execute("SELECT jj_link_admin_units(%s)", (ds,))
        conn.execute(
            """UPDATE dataset SET status = 'processed', processed_at = now(),
                      feature_count = (SELECT count(*) FROM admin_unit WHERE dataset_id = %s) WHERE id = %s""",
            (ds, ds))
        log(conn, ds, "info", f"Loaded hierarchical boundaries; {repaired} geometries repaired")
    print(f"Done. {repaired} geometries repaired.")


def load_file(conn, path: Path, level: str, name_field: str, code_field: str | None, name: str, source: str) -> None:
    import pyogrio

    gdf = pyogrio.read_dataframe(path)
    crs = gdf.crs.to_string() if gdf.crs else "EPSG:4326 (assumed)"
    if gdf.crs and gdf.crs.to_epsg() != 4326:
        gdf = gdf.to_crs(4326)
    ds = create_dataset(conn, name, level, source, path.name, {"original_crs": crs})
    conn.execute("UPDATE dataset SET original_crs = %s WHERE id = %s", (crs, ds))
    n = rep_n = 0
    with conn.transaction():
        for _, row in gdf.iterrows():
            props = {k: (None if v != v else v) for k, v in row.drop(labels="geometry").items()}
            props = json.loads(json.dumps(props, default=str))
            geom, rep = clean(shape(row.geometry.__geo_interface__) if row.geometry is not None else None)
            rep_n += rep
            nm = str(props.get(name_field) or "Unnamed")
            if geom is None:
                log(conn, ds, "error", "no usable polygon geometry; skipped", nm)
                continue
            conn.execute(
                """INSERT INTO admin_unit (dataset_id, level, name, code, original_attributes, geom)
                   VALUES (%s, %s, %s, %s, %s, ST_GeomFromWKB(%s, 4326))""",
                (ds, level, nm, str(props.get(code_field)) if code_field and props.get(code_field) else None,
                 Jsonb(props), shapely.to_wkb(geom)))
            n += 1
        conn.execute("SELECT jj_link_admin_units(%s)", (ds,))
        conn.execute("UPDATE dataset SET status = 'processed', processed_at = now(), feature_count = %s WHERE id = %s",
                     (n, ds))
    print(f"Loaded {human(n)} {level} units ({rep_n} repaired) as dataset {ds}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--topojson", type=Path)
    src.add_argument("--atlas-html", type=Path)
    src.add_argument("--file", type=Path)
    ap.add_argument("--save-topojson", type=Path)
    ap.add_argument("--level", choices=["state", "district", "block", "panchayat", "village"])
    ap.add_argument("--name-field")
    ap.add_argument("--code-field")
    ap.add_argument("--name", default="Administrative boundaries")
    ap.add_argument("--source", default="Bihar Waterbody Atlas admin layer (Census 2011 village codes)")
    ap.add_argument("--database-url")
    a = ap.parse_args()

    conn = connect(database_url(a.database_url))
    if a.file:
        if not (a.level and a.name_field):
            ap.error("--file needs --level and --name-field")
        load_file(conn, a.file, a.level, a.name_field, a.code_field, a.name, a.source)
        return

    if a.atlas_html:
        topo = extract_topojson_from_atlas(a.atlas_html)
        fname = a.atlas_html.name
    else:
        topo = json.loads(a.topojson.read_text(encoding="utf8"))
        fname = a.topojson.name
    if a.save_topojson:
        a.save_topojson.parent.mkdir(parents=True, exist_ok=True)
        a.save_topojson.write_text(json.dumps(topo, separators=(",", ":")), encoding="utf8")
        print(f"Saved TopoJSON to {a.save_topojson}")
    load_hierarchical(conn, topo, a.source, fname)


if __name__ == "__main__":
    main()
