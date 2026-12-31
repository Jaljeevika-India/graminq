"""Export of the *currently filtered* water bodies as CSV / GeoJSON / KML.

Serverless responses are limited in size (4.5 MB on Vercel), so exports are
paged with a keyset cursor (after_id).  The browser requests
    part=head  -> file header
    part=body  -> repeated until X-Export-Done: 1
    part=tail  -> file footer
and assembles one file.  The same endpoints work for a single request on a
normal server (limit up to 5000).
"""
from __future__ import annotations

import csv
import io
import json
from xml.sax.saxutils import escape

from .. import db
from ..filters import WaterbodyFilter, build_where, describe

COLUMNS = [
    ("waterbody_id", "w.id"),
    ("source_id", "w.source_id"),
    ("dataset", "d.name"),
    ("waterbody_type", "w.source_type"),
    ("source_area_ha", "w.source_area_ha"),
    ("calc_area_ha", "round(w.calc_area_ha::numeric, 4)"),
    ("state", "st.name"),
    ("district", "di.name"),
    ("block", "bl.name"),
    ("panchayat", "pa.name"),
    ("village", "vi.name"),
    ("village_code", "vi.code"),
    ("latitude", "round(ST_Y(w.rep_point)::numeric, 7)"),
    ("longitude", "round(ST_X(w.rep_point)::numeric, 7)"),
    ("road_dist_m", "round(w.road_dist_m::numeric, 1)"),
    ("river_dist_m", "round(w.river_dist_m::numeric, 0)"),
    ("canal_dist_m", "round(w.canal_dist_m::numeric, 0)"),
    ("cross_boundary_flag", "w.cross_boundary_flag"),
    ("survey_status", "w.survey_status"),
    ("intervention_status", "w.intervention_status"),
    ("source", "coalesce(w.source, d.source)"),
    ("source_agency", "coalesce(w.source_agency, d.source_agency)"),
    ("source_date", "coalesce(w.source_date, d.source_date)"),
    ("geom_repair_method", "w.geom_repair_method"),
]

JOINS = """
    JOIN dataset d ON d.id = w.dataset_id
    LEFT JOIN admin_unit st ON st.id = w.calc_state_id
    LEFT JOIN admin_unit di ON di.id = w.calc_district_id
    LEFT JOIN admin_unit bl ON bl.id = w.calc_block_id
    LEFT JOIN admin_unit pa ON pa.id = w.calc_panchayat_id
    LEFT JOIN admin_unit vi ON vi.id = w.calc_village_id
"""


def _rows(flt: WaterbodyFilter, after_id: int, limit: int, geometry: str | None) -> list[dict]:
    wh = build_where(flt)
    cols = ", ".join(f"{expr} AS {name}" for name, expr in COLUMNS)
    geom = ""
    if geometry == "geojson":
        geom = ", ST_AsGeoJSON(w.geom, 7) AS geometry"
    elif geometry == "kml":
        geom = ", ST_AsKML(w.geom, 7) AS geometry"
    sql = f"""
        SELECT {cols}, jj_wb_attributes(w.dataset_id, w.attr_profile, w.original_attributes, w.source_id, w.source_name, w.source_type, w.source_area_ha, w.source_lat, w.source_lon) AS original_attributes {geom}
        FROM waterbody w {JOINS}
        WHERE {wh.sql} AND w.id > %(after)s
        ORDER BY w.id
        LIMIT %(lim)s
    """
    return db.fetch_all(sql, {**wh.params, "after": after_id, "lim": limit})


def count(flt: WaterbodyFilter) -> int:
    wh = build_where(flt)
    return db.fetch_one(f"SELECT count(*) AS n FROM waterbody w WHERE {wh.sql}", wh.params)["n"]


def _csv_line(values) -> str:
    buf = io.StringIO()
    csv.writer(buf, lineterminator="\n").writerow(values)
    return buf.getvalue()


def head(fmt: str, flt: WaterbodyFilter) -> str:
    desc = "; ".join(describe(flt)) or "no attribute filters"
    if fmt == "csv":
        return "﻿" + _csv_line([c for c, _ in COLUMNS] + ["original_attributes"])
    if fmt == "geojson":
        return ('{"type":"FeatureCollection","name":"jaljeevika_waterbodies",'
                f'"description":{json.dumps("Filters: " + desc)},'
                '"crs":{"type":"name","properties":{"name":"urn:ogc:def:crs:OGC:1.3:CRS84"}},"features":[\n')
    if fmt == "kml":
        return ('<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2">\n<Document>\n'
                f"<name>Jaljeevika water bodies</name>\n<description>{escape('Filters: ' + desc)}</description>\n"
                '<Style id="wb"><LineStyle><color>ff7a6e0a</color><width>1.5</width></LineStyle>'
                "<PolyStyle><color>99d8c516</color></PolyStyle></Style>\n")
    raise ValueError("format must be csv, geojson or kml")


def tail(fmt: str) -> str:
    return {"csv": "", "geojson": "\n]}\n", "kml": "</Document>\n</kml>\n"}[fmt]


def body(fmt: str, flt: WaterbodyFilter, after_id: int, limit: int, first: bool) -> tuple[str, int | None]:
    geometry = {"csv": None, "geojson": "geojson", "kml": "kml"}[fmt]
    rows = _rows(flt, after_id, limit, geometry)
    out = io.StringIO()
    for i, r in enumerate(rows):
        attrs = r.pop("original_attributes") or {}
        g = r.pop("geometry", None)
        if fmt == "csv":
            out.write(_csv_line([r[c] for c, _ in COLUMNS] + [json.dumps(attrs, ensure_ascii=False)]))
        elif fmt == "geojson":
            if not (first and i == 0):
                out.write(",\n")
            props = {k: (str(v) if v is not None and not isinstance(v, (int, float, bool, str)) else v)
                     for k, v in r.items()}
            props["original_attributes"] = attrs
            out.write('{"type":"Feature","properties":')
            out.write(json.dumps(props, ensure_ascii=False, default=str))
            out.write(',"geometry":')
            out.write(g or "null")
            out.write("}")
        else:
            data = "".join(
                f'<Data name="{escape(k)}"><value>{escape("" if v is None else str(v))}</value></Data>'
                for k, v in r.items()
            ) + "".join(
                f'<Data name="src_{escape(str(k))}"><value>{escape("" if v is None else str(v))}</value></Data>'
                for k, v in attrs.items()
            )
            name = escape(f"{r['waterbody_type'] or 'Water body'} {r['waterbody_id']}")
            out.write(f"<Placemark><name>{name}</name><styleUrl>#wb</styleUrl>"
                      f"<ExtendedData>{data}</ExtendedData>{g or ''}</Placemark>\n")
    next_after = rows[-1]["waterbody_id"] if len(rows) == limit else None
    return out.getvalue(), next_after
