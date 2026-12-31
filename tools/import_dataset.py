"""GIS import pipeline (GeoPandas + Pyogrio/GDAL + Shapely/GEOS + PyProj -> PostGIS).

Handles KML, KMZ, Shapefile (.shp or .zip), GeoJSON, GeoPackage and CSV/XLSX with
latitude/longitude columns.  There is no feature-count limit (the Bihar NWIC KML has
152,363 polygons; Google Earth's 10,000 limit does not apply).

Steps (each is logged to import_log and summarised in a report):
    1 validate file   2 parse geometries   3 detect CRS   4 validate/repair geometry
    5 extract attributes   6 reproject to EPSG:4326   7 insert into PostGIS (COPY)
    8 compute derived fields in PostGIS (area in equal-area CRS, admin assignment,
      cross-boundary split, road distance)   9 ANALYZE (spatial indexes already exist)

Examples
    # inspect only (no database needed) -> reports/<file>.inspection.json + .md
    python tools/import_dataset.py wb_br.kml --inspect-only

    # NWIC / SAC Bihar water bodies (KML)
    python tools/import_dataset.py wb_br.kml --category waterbody \
        --name "NWIC Bihar Water Bodies" --source "NWIC / SAC Hydrological Layer (wb_sac_br)" \
        --source-agency "Space Applications Centre (SAC), ISRO" --type-field Name --area-field area_ha

    # many files at once (folders and wildcards work); overlaps are skipped automatically
    python tools/import_dataset.py "D:/nwic/states/*.kml" --name "NWIC India Water Bodies" --source "NWIC / SAC"

    # add more files to an existing dataset later
    python tools/import_dataset.py wb_jh.kml wb_up.kml --append-to 2

    # OpenStreetMap roads
    python tools/import_dataset.py data/raw/osm_roads_bihar.geojson --category road \
        --name "OSM roads (Bihar)" --source "OpenStreetMap contributors" --license "ODbL 1.0" \
        --name-field name --class-field highway --id-field osm_id
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import sys
import tempfile
import time
import zipfile
from collections import Counter
from pathlib import Path

import geopandas as gpd
import numpy as np
import pandas as pd
import pyogrio
import shapely
from psycopg.types.json import Jsonb

from common import ROOT, connect, database_url, human

SUPPORTED = {".kml", ".kmz", ".geojson", ".json", ".shp", ".zip", ".gpkg", ".csv", ".xlsx", ".xls"}
POLYGON_CATEGORIES = {"waterbody", "admin", "wetland", "settlement"}
# columns the GDAL KML driver synthesises for every placemark
KML_DRIVER_FIELDS = {"description", "timestamp", "begin", "end", "altitudeMode", "tessellate", "extrude",
                     "visibility", "drawOrder", "icon"}
AREA_SRID = 6933
LAT_NAMES = ("latitude", "lat", "y", "lat_dd", "gps_lat")
LON_NAMES = ("longitude", "lon", "long", "lng", "x", "lon_dd", "gps_lon", "gps_long")


class Log:
    def __init__(self):
        self.rows: list[tuple[str, str | None, str]] = []

    def __call__(self, level: str, msg: str, ref: str | None = None):
        self.rows.append((level, ref, msg))
        if level != "warning" or sum(1 for r in self.rows if r[0] == "warning") <= 20:
            print(f"  [{level}] {ref + ': ' if ref else ''}{msg}")


# ---------------------------------------------------------------------------
# 1-3  read + CRS
# ---------------------------------------------------------------------------
def read_any(path: Path, log: Log, lat_field=None, lon_field=None, sheet=None) -> tuple[gpd.GeoDataFrame, str]:
    ext = path.suffix.lower()
    if ext not in SUPPORTED:
        raise SystemExit(f"Unsupported file type {ext}. Supported: {', '.join(sorted(SUPPORTED))}")
    if ext == ".kmz":
        tmp = Path(tempfile.mkdtemp())
        with zipfile.ZipFile(path) as z:
            kml = [n for n in z.namelist() if n.lower().endswith(".kml")]
            if not kml:
                raise SystemExit("KMZ contains no .kml file")
            z.extract(kml[0], tmp)
            log("info", f"KMZ: reading {kml[0]}")
            path = tmp / kml[0]
            ext = ".kml"
    if ext in (".csv", ".xlsx", ".xls"):
        df = pd.read_csv(path) if ext == ".csv" else pd.read_excel(path, sheet_name=sheet or 0)
        return points_from_table(df, log, lat_field, lon_field), "EPSG:4326"
    if ext == ".zip":
        with zipfile.ZipFile(path) as z:
            shp = [n for n in z.namelist() if n.lower().endswith(".shp")]
            gj = [n for n in z.namelist() if n.lower().endswith((".geojson", ".json"))]
        target = f"/vsizip/{path.as_posix()}/{(shp or gj)[0]}" if (shp or gj) else None
        if not target:
            raise SystemExit("ZIP contains no .shp or .geojson")
        if shp:
            with zipfile.ZipFile(path) as z:
                if not any(n.lower().endswith(".prj") for n in z.namelist()):
                    log("warning", "Shapefile has no .prj; assuming EPSG:4326")
        gdf = pyogrio.read_dataframe(target)
    else:
        gdf = pyogrio.read_dataframe(path)
    crs = gdf.crs.to_string() if gdf.crs is not None else None
    if crs is None:
        b = gdf.total_bounds
        if np.all(np.abs(b[[0, 2]]) <= 180) and np.all(np.abs(b[[1, 3]]) <= 90):
            log("warning", "No CRS in file; coordinates look like degrees, assuming EPSG:4326")
            gdf = gdf.set_crs(4326)
            crs = "EPSG:4326 (assumed)"
        else:
            raise SystemExit("File has no CRS and coordinates are not lat/lon. Re-export with a .prj / CRS.")
    else:
        epsg = gdf.crs.to_epsg()
        crs = f"EPSG:{epsg}" if epsg else gdf.crs.to_string()
    return gdf, crs


def _first(props: dict, fields: str | None):
    """The first non-empty value of a comma list of fields (e.g. --type-field l4type,level_iii)."""
    for f in (fields or "").split(","):
        val = props.get(f.strip()) if f.strip() else None
        if val not in (None, "") and not (isinstance(val, str) and not val.strip()):
            return val
    return None


def points_from_table(df: pd.DataFrame, log: Log, lat_field=None, lon_field=None) -> gpd.GeoDataFrame:
    cols = {c.lower().strip(): c for c in df.columns}
    lat = lat_field or next((cols[n] for n in LAT_NAMES if n in cols), None)
    lon = lon_field or next((cols[n] for n in LON_NAMES if n in cols), None)
    if lat and lon:
        la = pd.to_numeric(df[lat], errors="coerce")
        lo = pd.to_numeric(df[lon], errors="coerce")
    else:
        # a single "Location" column like "19.555631, 80.196747"
        loc = next((c for c in df.columns if str(c).lower().strip() in ("location", "gps", "coordinates", "latlong")),
                   None)
        if not loc:
            raise SystemExit("Could not find latitude/longitude columns (or a 'Location' column 'lat, lon').")
        parts = df[loc].astype(str).str.extract(r"(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)")
        la, lo = pd.to_numeric(parts[0], errors="coerce"), pd.to_numeric(parts[1], errors="coerce")
        log("info", f"coordinates parsed from '{loc}' column")
    bad = la.isna() | lo.isna() | (la.abs() > 90) | (lo.abs() > 180)
    for i in df.index[bad]:
        log("error", "row has no valid latitude/longitude", f"row {i + 2}")
    geom = [shapely.Point(x, y) if not b else None for x, y, b in zip(lo, la, bad)]
    return gpd.GeoDataFrame(df, geometry=geom, crs=4326)


# ---------------------------------------------------------------------------
# inspection (spec item 36)
# ---------------------------------------------------------------------------
def guess_field(df: pd.DataFrame, names: tuple[str, ...], numeric: bool = False) -> str | None:
    low = {c.lower(): c for c in df.columns}
    for n in names:
        if n in low:
            c = low[n]
            if not numeric or pd.api.types.is_numeric_dtype(df[c]):
                return c
    return None


def guess_id_field(df: pd.DataFrame) -> str | None:
    candidates = [c for c in df.columns if c.lower() in ("id", "id2", "objectid", "objectid_1", "fid", "wb_id",
                                                           "waterbody_id", "uid", "osm_id", "wbid")]
    for c in candidates:
        s = df[c]
        if s.notna().all() and (s.astype(str) != "").all() and s.is_unique:
            return c
    return None


def inspect(gdf: gpd.GeoDataFrame, path: Path, crs: str, log: Log, id_field=None) -> dict:
    geoms = gdf.geometry
    types = Counter(g.geom_type if g is not None else "None" for g in geoms)
    valid = shapely.is_valid(geoms.values)
    empties = int(sum(1 for g in geoms if g is None or g.is_empty))
    reasons = Counter()
    for g in geoms[~valid & geoms.notna()]:
        r = shapely.is_valid_reason(g)
        reasons[r.split("[")[0].strip()] += 1
    parts = [len(g.geoms) if hasattr(g, "geoms") else 1 for g in geoms if g is not None]
    holes = sum(len(p.interiors) for g in geoms if g is not None and g.geom_type in ("Polygon", "MultiPolygon")
                for p in (g.geoms if g.geom_type == "MultiPolygon" else [g]))
    attrs = gdf.drop(columns=gdf.geometry.name)
    idf = id_field or guess_id_field(attrs)
    dup = int(attrs[idf].duplicated().sum()) if idf else None
    area_fields = [c for c in attrs.columns if "area" in c.lower() or c.lower() in ("shape_area", "ha", "hectare")]
    fields = []
    for c in attrs.columns:
        s = attrs[c]
        nn = s.dropna()
        nn = nn[nn.astype(str) != ""]
        fields.append({"name": c, "dtype": str(s.dtype), "non_null": int(len(nn)),
                       "distinct": int(nn.nunique()) if len(nn) else 0,
                       "sample": [str(v) for v in nn.unique()[:5]]})
    b = gdf.to_crs(4326).total_bounds if gdf.crs else gdf.total_bounds
    rep = {
        "file": str(path), "file_size_mb": round(path.stat().st_size / 1e6, 1),
        "features": int(len(gdf)), "crs": crs, "geometry_types": dict(types),
        "multipart_features": int(sum(1 for p in parts if p > 1)), "max_parts": int(max(parts) if parts else 0),
        "polygon_holes": int(holes), "empty_geometries": empties,
        "invalid_geometries": int((~valid).sum() - empties), "invalid_reasons": dict(reasons),
        "bounds_wgs84": [round(float(x), 6) for x in b],
        "id_field": idf, "duplicate_ids": dup, "area_fields": area_fields, "fields": fields,
    }
    if gdf.geometry.geom_type.isin(["Polygon", "MultiPolygon"]).any():
        calc = gdf.to_crs(AREA_SRID).area / 10_000
        rep["calc_area_ha_total"] = round(float(calc.sum()), 2)
        rep["calc_area_crs"] = f"EPSG:{AREA_SRID}"
        for af in area_fields:
            if pd.api.types.is_numeric_dtype(attrs[af]):
                src = attrs[af]
                ratio = (calc / src.replace(0, np.nan)).median()
                rep.setdefault("area_field_comparison", {})[af] = {
                    "source_total": round(float(src.sum()), 2), "median_calc_to_source_ratio": round(float(ratio), 5)}
        rep["area_classes_calc"] = {k: int(v) for k, v in pd.cut(
            calc, [0, 0.1, 0.5, 1, 3, 5, math.inf], right=False,
            labels=["<0.1", "0.1-0.5", "0.5-1", "1-3", "3-5", ">=5"]).value_counts().sort_index().items()}
    return rep


def write_report(rep: dict, name: str) -> Path:
    out = ROOT / "reports"
    out.mkdir(exist_ok=True)
    stem = Path(name).stem
    (out / f"{stem}.inspection.json").write_text(json.dumps(rep, indent=2, default=str), encoding="utf8")
    lines = [f"# Import inspection: {Path(rep['file']).name}", "",
             f"* File size: {rep['file_size_mb']} MB", f"* Features: {human(rep['features'])}",
             f"* CRS: {rep['crs']}", f"* Geometry types: {rep['geometry_types']}",
             f"* Multipart features: {human(rep['multipart_features'])} (max parts {rep['max_parts']})",
             f"* Polygon holes: {human(rep['polygon_holes'])}",
             f"* Empty geometries: {rep['empty_geometries']}",
             f"* Invalid geometries: {rep['invalid_geometries']} {rep['invalid_reasons'] or ''}",
             f"* Bounds (WGS84): {rep['bounds_wgs84']}",
             f"* ID field: {rep['id_field']} (duplicates: {rep['duplicate_ids']})",
             f"* Existing area fields: {', '.join(rep['area_fields']) or 'none'}"]
    if "calc_area_ha_total" in rep:
        lines += [f"* Calculated area ({rep['calc_area_crs']}): {rep['calc_area_ha_total']:,} ha"]
        for k, v in (rep.get("area_field_comparison") or {}).items():
            lines += [f"  * vs source `{k}`: source total {v['source_total']:,}; "
                      f"median calc/source ratio {v['median_calc_to_source_ratio']}"]
        lines += ["", "| Area class (calc) | Count |", "|---|---:|"]
        lines += [f"| {k} ha | {v:,} |" for k, v in rep["area_classes_calc"].items()]
    lines += ["", "| Field | Type | Non-null | Distinct | Sample |", "|---|---|---:|---:|---|"]
    lines += [f"| {f['name']} | {f['dtype']} | {f['non_null']:,} | {f['distinct']:,} | "
              f"{', '.join(f['sample'])[:80]} |" for f in rep["fields"]]
    md = out / f"{stem}.inspection.md"
    md.write_text("\n".join(lines) + "\n", encoding="utf8")
    return md


# ---------------------------------------------------------------------------
# 4  validate / repair
# ---------------------------------------------------------------------------
def repair(g, want_polygon: bool):
    """-> (geometry | None, was_invalid, reason, method)."""
    if g is None or g.is_empty:
        return None, False, "empty geometry", None
    g = shapely.force_2d(g)
    if g.is_valid:
        fixed, inv, reason, method = g, False, None, None
    else:
        inv, reason = True, shapely.is_valid_reason(g)
        fixed, method = shapely.make_valid(g), "make_valid"
        if want_polygon and fixed.geom_type == "GeometryCollection":
            polys = [p for p in fixed.geoms if p.geom_type in ("Polygon", "MultiPolygon")]
            fixed = shapely.union_all(polys) if polys else shapely.Polygon()
        if fixed.is_empty or not fixed.is_valid:
            fixed, method = g.buffer(0), "buffer0"
    if want_polygon and fixed.geom_type == "Polygon":
        fixed = shapely.MultiPolygon([fixed])
    if fixed.is_empty:
        return None, inv, reason or "empty after repair", None
    return fixed, inv, reason, method


def clean_value(v):
    if v is None:
        return None
    if isinstance(v, float) and math.isnan(v):
        return None
    if isinstance(v, (np.integer,)):
        return int(v)
    if isinstance(v, (np.floating,)):
        return None if np.isnan(v) else float(v)
    if isinstance(v, (pd.Timestamp, dt.date, dt.datetime)):
        return v.isoformat()
    if isinstance(v, (bytes, bytearray)):
        return v.hex()
    return v


def to_float(v):
    try:
        f = float(v)
        return None if math.isnan(f) else f
    except (TypeError, ValueError):
        return None


# ---------------------------------------------------------------------------
# Multi-file, streaming import
# ---------------------------------------------------------------------------
STREAM_THRESHOLD_BYTES = 1_000_000_000   # files above ~1 GB are streamed in batches
BATCH = 20_000

WB_COLS = ("dataset_id, source_id, source_name, source_type, source_area_ha, source_lat, source_lon, source, "
           "source_agency, source_date, original_crs, original_attributes, geom, geom_was_invalid, "
           "geom_invalid_reason, geom_repair_method, source_id_duplicate")
LF_COLS = "dataset_id, category, source_id, name, feature_class, original_attributes, geom"


def expand_inputs(items: list[str]) -> list[Path]:
    """Files, folders (all supported files inside) and wildcards (Windows shells don't expand them)."""
    import glob
    out: list[Path] = []
    for it in items:
        matches = [Path(m) for m in glob.glob(it)] if any(c in it for c in "*?[") else [Path(it)]
        for p in matches:
            if p.is_dir():
                out += sorted(q for q in p.rglob("*") if q.suffix.lower() in SUPPORTED)
            else:
                out.append(p)
    seen, uniq = set(), []
    for p in out:
        k = p.resolve()
        if k not in seen:
            seen.add(k)
            uniq.append(p)
    return uniq


def gdal_path(path: Path, log: Log) -> Path | str:
    ext = path.suffix.lower()
    if ext == ".kmz":
        tmp = Path(tempfile.mkdtemp())
        with zipfile.ZipFile(path) as z:
            kml = [n for n in z.namelist() if n.lower().endswith(".kml")]
            if not kml:
                raise SystemExit(f"{path.name}: KMZ contains no .kml file")
            z.extract(kml[0], tmp)
        log("info", f"KMZ: reading {kml[0]}")
        return tmp / kml[0]
    if ext == ".zip":
        with zipfile.ZipFile(path) as z:
            names = z.namelist()
        inner = [n for n in names if n.lower().endswith(".shp")] or [n for n in names if n.lower().endswith((".geojson", ".json"))]
        if not inner:
            raise SystemExit(f"{path.name}: ZIP contains no .shp or .geojson")
        return f"/vsizip/{path.as_posix()}/{inner[0]}"
    return path


def iter_batches(path: Path, log: Log):
    """Stream a vector file in batches (constant memory) -> (GeoDataFrame, crs_label)."""
    import pyarrow as pa
    src = gdal_path(path, log)
    with pyogrio.open_arrow(src, batch_size=BATCH, use_pyarrow=True) as (meta, reader):
        crs = meta.get("crs") or "EPSG:4326"
        gcol = meta.get("geometry_name") or "wkb_geometry"
        for batch in reader:
            df = pa.Table.from_batches([batch]).to_pandas()
            geoms = shapely.from_wkb(df.pop(gcol).values) if gcol in df else [None] * len(df)
            yield gpd.GeoDataFrame(df, geometry=list(geoms), crs=crs), crs


def create_dataset(conn, a, file: Path, crs: str, rep: dict, fields: list, mapping: dict) -> int:
    return conn.execute(
        """INSERT INTO dataset (name, category, admin_level, source, source_agency, source_date, source_url, license,
                                description, file_name, file_size_bytes, file_format, original_crs, geometry_types,
                                fields, field_mapping, status, metadata)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'importing',%s) RETURNING id""",
        (a.name, a.category, a.admin_level, a.source, a.source_agency, a.source_date, a.source_url, a.license,
         a.description, file.name, 0, file.suffix.lstrip(".").lower(), crs,
         list(rep.get("geometry_types", {})) or None, Jsonb(fields), Jsonb(mapping),
         Jsonb({"inspection": {k: v for k, v in rep.items() if k != "fields"}})),
    ).fetchone()["id"]


class Loader:
    """Repairs, reprojects and loads GeoDataFrame chunks into one dataset (with cross-file de-duplication)."""

    def __init__(self, conn, a, ds: int, job: int, crs: str, log: Log):
        self.conn, self.a, self.ds, self.job, self.crs, self.log = conn, a, ds, job, crs, log
        self.counts = Counter()
        self.new_ids: list[int] = []
        self.id_field = a.id_field
        self.dropped: list[str] | None = None

    def load(self, gdf: gpd.GeoDataFrame) -> None:
        a, log = self.a, self.log
        want_poly = a.category in POLYGON_CATEGORIES
        attrs = gdf.drop(columns=gdf.geometry.name)
        if self.dropped is None:     # decided on the first chunk, applied to all
            self.dropped = [c for c in attrs.columns
                            if (c in KML_DRIVER_FIELDS and attrs[c].astype(str).nunique() <= 1)
                            or attrs[c].isna().all() or (attrs[c].astype(str) == "").all()]
            if self.dropped:
                log("info", f"dropped empty/boilerplate columns: {', '.join(self.dropped)}")
            if not self.id_field:
                self.id_field = guess_id_field(attrs)
            elif self.id_field not in attrs.columns:
                # GDAL renames clashing KML fields (id -> id2); the browser parser does not
                alias = (self.id_field[:-1] if self.id_field.endswith("2") else self.id_field + "2")
                if alias in attrs.columns:
                    log("info", f"ID field '{self.id_field}' is called '{alias}' in this file; using it")
                    self.id_field = alias
                else:
                    raise SystemExit(f"ID field '{self.id_field}' not found in {', '.join(map(str, attrs.columns))}. "
                                     "The file does not match the dataset; import it as a new dataset or pass --id-field.")
        attrs = attrs.drop(columns=[c for c in self.dropped if c in attrs.columns])
        refs = (attrs[self.id_field].astype(str).tolist() if self.id_field and self.id_field in attrs
                else [f"#{self.counts['received'] + i + 1}" for i in range(len(gdf))])

        fixed, meta = [], []
        for i, g in enumerate(gdf.geometry.values):
            f, inv, reason, method = repair(g, want_poly and g is not None and g.geom_type.endswith("Polygon"))
            if f is None:
                self.counts["empty" if not inv else "failed"] += 1
                log("error", f"geometry {'empty' if not inv else 'could not be repaired'}: {reason}", refs[i])
            elif inv:
                self.counts["repaired"] += 1
                log("warning", f"invalid geometry repaired with {method} ({reason})", refs[i])
            else:
                self.counts["valid"] += 1
            fixed.append(f)
            meta.append((inv, reason, method))
        gs = gpd.GeoSeries(fixed, crs=gdf.crs)
        if gdf.crs is not None and gdf.crs.to_epsg() != 4326:
            gs = gs.to_crs(4326)
            bad = ~gs.is_valid & gs.notna()
            if bad.any():
                gs[bad] = gs[bad].apply(lambda g: repair(g, want_poly)[0])
        self.counts["received"] += len(gdf)

        records = attrs.to_dict("records")
        stage_cols = WB_COLS if a.category == "waterbody" else LF_COLS
        c = self.conn
        with c.transaction():
            # staging tables: same column types, no defaults/constraints (so no sequence values are consumed)
            c.execute(f"CREATE TEMP TABLE IF NOT EXISTS _stage_wb ON COMMIT DELETE ROWS AS "
                      f"SELECT {WB_COLS} FROM waterbody WITH NO DATA")
            c.execute(f"CREATE TEMP TABLE IF NOT EXISTS _stage_lf ON COMMIT DELETE ROWS AS "
                      f"SELECT {LF_COLS} FROM layer_feature WITH NO DATA")
            stage = "_stage_wb" if a.category == "waterbody" else "_stage_lf"
            with c.cursor().copy(f"COPY {stage} ({stage_cols}) FROM STDIN") as cp:
                for i, (props, g) in enumerate(zip(records, gs.values)):
                    if g is None:
                        continue
                    props = {k: clean_value(v) for k, v in props.items()}
                    sid = (str(props.get(self.id_field)) if self.id_field and props.get(self.id_field) not in (None, "")
                           else f"row-{self.counts['received'] - len(gdf) + i + 1}")
                    ewkb = shapely.to_wkb(shapely.set_srid(g, 4326), hex=True, include_srid=True)
                    js = json.dumps(props, ensure_ascii=False, default=str)
                    if a.category == "waterbody":
                        area = to_float(props.get(a.area_field)) if a.area_field else None
                        if area is not None and a.area_factor:
                            area *= a.area_factor
                        inv, reason, method = meta[i]
                        cp.write_row((self.ds, sid, props.get(a.name_field) if a.name_field else None,
                                      _first(props, a.type_field), area,
                                      to_float(props.get(a.lat_field)) if a.lat_field else None,
                                      to_float(props.get(a.lon_field)) if a.lon_field else None,
                                      a.source, a.source_agency, a.source_date, self.crs, js, ewkb,
                                      inv, reason, method, False))
                    else:
                        cp.write_row((self.ds, a.category, sid, props.get(a.name_field) if a.name_field else None,
                                      props.get(a.class_field) if a.class_field else None, js, ewkb))
            staged = c.execute(f"SELECT count(*) AS n FROM {stage}").fetchone()["n"]
            if a.category == "waterbody":
                dedupe = """AND NOT EXISTS (
                        SELECT 1 FROM waterbody w JOIN dataset d ON d.id = w.dataset_id AND d.status <> 'deleted'
                        WHERE w.source_id = s.source_id AND ST_DWithin(w.geom, ST_PointOnSurface(s.geom), 0.00005))""" \
                    if not a.keep_duplicates else ""
                # an ID repeated inside this dataset at a different place is kept but flagged
                rows = c.execute(f"""
                    INSERT INTO waterbody ({WB_COLS})
                    SELECT s.dataset_id, s.source_id, s.source_name, s.source_type, s.source_area_ha, s.source_lat,
                           s.source_lon, s.source, s.source_agency, s.source_date, s.original_crs,
                           s.original_attributes, s.geom, s.geom_was_invalid, s.geom_invalid_reason,
                           s.geom_repair_method,
                           EXISTS (SELECT 1 FROM waterbody w2 WHERE w2.dataset_id = s.dataset_id
                                   AND w2.source_id = s.source_id)
                    FROM (SELECT DISTINCT ON (source_id, ST_AsBinary(ST_PointOnSurface(geom))) * FROM {stage}) s
                    WHERE TRUE {dedupe}
                    RETURNING id, source_id_duplicate""").fetchall()
                self.counts["duplicates"] += sum(1 for r in rows if r["source_id_duplicate"])
            else:
                dedupe = """AND NOT EXISTS (SELECT 1 FROM layer_feature lf WHERE lf.category = s.category
                                          AND lf.source_id = s.source_id)""" if not a.keep_duplicates else ""
                rows = c.execute(f"""
                    INSERT INTO layer_feature ({LF_COLS})
                    SELECT DISTINCT ON (s.source_id) s.dataset_id, s.category, s.source_id, s.name, s.feature_class,
                           s.original_attributes, s.geom
                    FROM {stage} s WHERE TRUE {dedupe}
                    RETURNING id""").fetchall()
            self.counts["inserted"] += len(rows)
            self.counts["skipped"] += staged - len(rows)
            self.new_ids += [r["id"] for r in rows]
            if a.category != "waterbody":
                self.new_ids = []       # only water bodies need derivation


def run_import(a, files: list[Path]) -> None:
    conn = connect(database_url(a.database_url))
    ds = a.append_to
    if ds:
        row = conn.execute("SELECT id, category, name, field_mapping, source, source_agency, source_date "
                           "FROM dataset WHERE id = %s AND status <> 'deleted'", (ds,)).fetchone()
        if not row:
            sys.exit(f"--append-to: dataset {ds} not found")
        a.category = row["category"]
        # reuse the dataset's field mapping and source metadata unless overridden
        fm = row["field_mapping"] or {}
        for k in ("id_field", "type_field", "area_field", "name_field", "class_field"):
            if getattr(a, k) is None and fm.get(k):
                setattr(a, k, fm[k])
        a.source = a.source or row["source"]
        a.source_agency = a.source_agency or row["source_agency"]
        a.source_date = a.source_date or row["source_date"]
        print(f"Appending to dataset {ds} ({row['name']})")
    all_new: list[int] = []
    grand = Counter()
    t_all = time.time()

    for n_file, path in enumerate(files, 1):
        print(f"\n[{n_file}/{len(files)}] {path} ({path.stat().st_size / 1e6:.1f} MB)")
        log = Log()
        stream = a.stream or path.stat().st_size > STREAM_THRESHOLD_BYTES
        if stream and path.suffix.lower() in (".csv", ".xlsx", ".xls"):
            stream = False
        t0 = time.time()
        if stream:
            info = pyogrio.read_info(gdal_path(path, log))
            crs = info.get("crs") or "EPSG:4326"
            rep = {"file": str(path), "features": int(info.get("features") or -1), "crs": crs,
                   "geometry_types": {info.get("geometry_type") or "Unknown": int(info.get("features") or 0)},
                   "fields": [], "area_fields": [f for f in info["fields"] if "area" in f.lower()], "streamed": True}
            print(f"  streaming {human(rep['features'])} features in batches of {human(BATCH)} (CRS {crs})")
            batches = iter_batches(path, log)
            fields = [{"name": f} for f in info["fields"]]
        else:
            gdf, crs = read_any(path, log, a.lat_field, a.lon_field, a.sheet)
            rep = inspect(gdf, path, crs, log, a.id_field)
            write_report(rep, path.name)
            print(f"  {human(len(gdf))} features, CRS {crs}, read in {time.time() - t0:.0f}s")
            batches = [(gdf, crs)]
            fields = [{"name": f["name"], "dtype": f["dtype"]} for f in rep["fields"]]
        if a.category == "waterbody" and not a.type_field:
            names = [f["name"] for f in fields]
            a.type_field = next((n for n in names if n.lower() in ("level_iii", "waterbody_type", "wb_type", "type")),
                                "Name" if "Name" in names else None)
        if a.category == "waterbody":
            a.area_field = a.area_field or next((f for f in rep.get("area_fields", []) if f.lower() in ("area_ha", "area", "ha")), None)
        mapping = {"id_field": a.id_field or rep.get("id_field"), "type_field": a.type_field,
                   "area_field": a.area_field, "name_field": a.name_field, "class_field": a.class_field}
        a.id_field = mapping["id_field"]
        if not ds:
            if not a.name:
                sys.exit("--name is required to import (or use --append-to DATASET_ID)")
            ds = create_dataset(conn, a, path, crs, rep, fields, mapping)
            print(f"  created dataset {ds}")
        job = conn.execute(
            """INSERT INTO import_job (dataset_id, client, features_detected, reprojected_from, report, file_name)
               VALUES (%s, 'cli', %s, %s, %s, %s) RETURNING id""",
            (ds, rep.get("features"), None if str(crs).startswith("EPSG:4326") else crs,
             Jsonb({"inspection": {k: v for k, v in rep.items() if k != "fields"}}), path.name)).fetchone()["id"]
        conn.execute("UPDATE dataset SET status = 'importing', file_size_bytes = coalesce(file_size_bytes, 0) + %s "
                     "WHERE id = %s", (path.stat().st_size, ds))

        loader = Loader(conn, a, ds, job, str(crs), log)
        for gdf, _ in batches:
            loader.load(gdf)
            print(f"  loaded {human(loader.counts['received'])} "
                  f"(inserted {human(loader.counts['inserted'])}, skipped {human(loader.counts['skipped'])} already imported)",
                  flush=True)
        if log.rows:
            conn.cursor().executemany(
                "INSERT INTO import_log (job_id, dataset_id, level, feature_ref, message) VALUES (%s,%s,%s,%s,%s)",
                [(job, ds, lv, ref, msg) for lv, ref, msg in log.rows])
        k = loader.counts
        if k["skipped"]:
            conn.execute("INSERT INTO import_log (job_id, dataset_id, level, message) VALUES (%s,%s,'info',%s)",
                         (job, ds, f"{k['skipped']} features skipped: already imported (same source ID at the same location)"))
        conn.execute(
            """UPDATE import_job SET status = 'complete', finished_at = now(), features_received = %s,
                      features_inserted = %s, valid_geometries = %s, repaired_geometries = %s, failed_geometries = %s,
                      empty_geometries = %s, duplicate_ids = %s, features_skipped = %s WHERE id = %s""",
            (k["received"], k["inserted"], k["valid"], k["repaired"], k["failed"], k["empty"], k["duplicates"],
             k["skipped"], job))
        all_new += loader.new_ids
        grand.update(k)
        print(f"  file done in {time.time() - t0:.0f}s: {dict(k)}")

    if a.category != "admin" and not a.no_compact:
        print("  compacting (simplify outlines within compact_tolerance_m, remove repeated attributes) ...", flush=True)
        c = conn.execute("SELECT jj_compact_dataset(%s) AS r", (ds,)).fetchone()["r"]
        if c.get("bytes_before"):
            print(f"  compacted: {c['bytes_before'] / 1e6:,.1f} MB -> {c['bytes_after'] / 1e6:,.1f} MB"
                  f"; stored once for the dataset: {', '.join(c.get('constant_attributes') or {}) or 'none'}")
    conn.execute("ANALYZE waterbody; ANALYZE layer_feature")
    if a.category == "waterbody" and all_new and not a.skip_derive:
        derive_ids(conn, all_new, a.chunk)
    table = "waterbody" if a.category == "waterbody" else "layer_feature"
    conn.execute(
        f"""UPDATE dataset SET status = 'processed', processed_at = now(),
                  feature_count = (SELECT count(*) FROM {table} WHERE dataset_id = %s),
                  geometry_types = (SELECT array_agg(DISTINCT GeometryType(geom)) FROM {table} WHERE dataset_id = %s)
           WHERE id = %s""", (ds, ds, ds))
    conn.execute("SELECT jj_tag_states()")          # register new states / tag datasets (state packs)
    if a.category == "waterbody":
        print("  refreshing map cluster grid ...")
        conn.execute("SELECT jj_refresh_grid()")

    print(f"\nImport complete: {len(files)} file(s) into dataset {ds} in {(time.time() - t_all) / 60:.1f} min")
    print(f"  Features read:               {human(grand['received'])}")
    print(f"  Inserted:                    {human(grand['inserted'])}")
    print(f"  Skipped (already imported):  {human(grand['skipped'])}")
    print(f"  Valid geometries:            {human(grand['valid'])}")
    print(f"  Invalid geometries repaired: {human(grand['repaired'])}")
    print(f"  Failed / empty:              {grand['failed']} / {grand['empty']}")
    print(f"  Duplicate IDs (flagged):     {grand['duplicates']}")
    if a.category in ("road", "river", "canal"):
        print("\nNew layer loaded. Recompute water-body distances:  python tools/compute_derived.py")


def derive_ids(conn, ids: list[int], chunk: int) -> None:
    t0 = time.time()
    print(f"  deriving area / admin / cross-boundary / road, river & canal distance for {human(len(ids))} water bodies")
    for k in range(0, len(ids), chunk):
        part = ids[k:k + chunk]
        conn.execute("SELECT jj_derive_waterbodies(%s::bigint[])", (part,))
        done = k + len(part)
        rate = done / max(time.time() - t0, 1e-6)
        print(f"    {human(done)} / {human(len(ids))}  ({rate:.0f}/s, eta {(len(ids) - done) / rate / 60:.1f} min)", flush=True)
    conn.execute("ANALYZE waterbody; ANALYZE waterbody_admin_split")


def derive_all(conn, dataset_id: int | None, chunk: int) -> None:
    ids = [r["id"] for r in conn.execute(
        "SELECT id FROM waterbody WHERE (%s::int IS NULL OR dataset_id = %s) ORDER BY id",
        (dataset_id, dataset_id)).fetchall()]
    derive_ids(conn, ids, chunk)
    conn.execute("SELECT jj_refresh_grid()")


# ---------------------------------------------------------------------------
def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("files", nargs="+", help="files, folders or wildcards (e.g. data/states/*.kml)")
    ap.add_argument("--inspect-only", action="store_true")
    ap.add_argument("--append-to", type=int, metavar="DATASET_ID", help="add the files to an existing dataset")
    ap.add_argument("--keep-duplicates", action="store_true",
                    help="do NOT skip features already imported (same source ID at the same location)")
    ap.add_argument("--stream", action="store_true", help="stream in batches (automatic for files > 1 GB)")
    ap.add_argument("--category", default="waterbody",
                    choices=["waterbody", "road", "river", "stream", "canal", "dam", "wetland", "railway",
                             "settlement", "school", "field_visit", "other"])
    ap.add_argument("--admin-level")
    ap.add_argument("--name")
    ap.add_argument("--source")
    ap.add_argument("--source-agency")
    ap.add_argument("--source-date", type=dt.date.fromisoformat)
    ap.add_argument("--source-url")
    ap.add_argument("--license")
    ap.add_argument("--description")
    ap.add_argument("--id-field")
    ap.add_argument("--type-field")
    ap.add_argument("--area-field")
    ap.add_argument("--area-factor", type=float, help="multiply source area by this to get hectares")
    ap.add_argument("--name-field")
    ap.add_argument("--class-field")
    ap.add_argument("--lat-field")
    ap.add_argument("--lon-field")
    ap.add_argument("--sheet")
    ap.add_argument("--chunk", type=int, default=3000)
    ap.add_argument("--skip-derive", action="store_true")
    ap.add_argument("--no-compact", action="store_true",
                    help="keep every outline point and attribute (default: compact, see compact_tolerance_m)")
    ap.add_argument("--database-url")
    a = ap.parse_args()

    files = expand_inputs(a.files)
    missing = [f for f in files if not f.exists()]
    if missing or not files:
        sys.exit(f"File(s) not found: {', '.join(map(str, missing)) or a.files}")
    if a.inspect_only:
        for f in files:
            log = Log()
            print(f"Reading {f} ({f.stat().st_size / 1e6:.1f} MB) ...")
            gdf, crs = read_any(f, log, a.lat_field, a.lon_field, a.sheet)
            rep = inspect(gdf, f, crs, log, a.id_field)
            print(f"  report: {write_report(rep, f.name)}")
            print(json.dumps({k: v for k, v in rep.items() if k != "fields"}, indent=2, default=str))
        return
    run_import(a, files)


if __name__ == "__main__":
    main()
