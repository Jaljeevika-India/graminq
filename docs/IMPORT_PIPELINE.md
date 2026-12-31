# GIS import pipeline

Two entry points write the same tables and end in the same PostGIS function
(`jj_derive_waterbodies`), so the results are identical.

| Step | Browser (Data Upload page) | CLI (`tools/import_dataset.py`) |
|---|---|---|
| 1 Validate file | extension, readable, non-empty | same |
| 2 Parse | streaming Web Worker parsers (KML/KMZ, GeoJSON, zipped SHP, CSV, XLSX) | Pyogrio / GDAL (any OGR format), pandas for tables |
| 3 Detect CRS | KML → 4326; GeoJSON `crs` member (e.g. EPSG:7755); `.prj`; user override | GDAL CRS; lat/lon heuristic if missing |
| 4 Validate / repair | server: `ST_IsValid` → `ST_MakeValid` → `ST_Buffer(0)` fallback | Shapely `make_valid` → `buffer(0)` fallback |
| 5 Extract attributes | every property → `original_attributes` | same (empty KML-driver columns dropped and listed) |
| 6 Area | `ST_Area` in EPSG:6933 | same (plus a comparison against source area in the report) |
| 7 Transform | `ST_Transform(g, 4326)` | GeoPandas `to_crs(4326)` (re-checked for validity) |
| 8 Insert | `jj_ingest_features()` per batch | `COPY` |
| 9 Indexes | exist beforehand (GiST); `ANALYZE` | same |
| 10 Derive | admin assignment, cross-boundary split, road distance | same, chunked |
| 11 Available | immediately on the map | same |

Nothing is silently discarded. Every repaired, empty, unreadable or duplicate-ID feature gets an
`import_log` row with the feature's source ID. Admins see the log under Admin → Datasets → Log.

## Inspection report (spec item 36)

`python tools/import_dataset.py FILE --inspect-only` writes `reports/<file>.inspection.md` and
`.json`. The report covers feature count, geometry types, CRS, multipart and hole counts,
invalid geometries by GEOS reason, bounds, the ID field and its duplicates, existing area fields
compared with calculated area, and a per-field table (type, filled count, distinct values,
examples). The browser shows the same information before import.

Bihar result (`wb_br.kml`, 349 MB): 152,363 MultiPolygon, EPSG:4326, 9 invalid (ring
self-intersection), 0 duplicate IDs, 17 multipart, 256 with holes. Calculated area is
170,976 ha; source `area_ha` totals 164,564 ha (−3.8 %, an EPSG:7755 artefact).

## Supported inputs

* **KML / KMZ**: Placemark `name`, `SimpleData`, `Data/value`; Polygon (with holes),
  MultiGeometry, LineString, Point. No 10,000-feature limit.
* **GeoJSON**: any CRS via the legacy `crs` member, or chosen by the user.
* **Shapefile**: a ZIP containing `.shp` + `.dbf` + `.shx` (+ `.prj`; reprojected to WGS 84).
* **CSV / Excel**: `latitude`/`longitude` (or `lat`/`lon`/`x`/`y`) columns, or one `Location`
  column like `25.61, 85.14`, as in the Jaljeevika survey form. Source area can be given in
  ha, acres, guntha, m² or bigha. Points get no calculated area, so their source area is used
  for filtering (`analysis_area_ha`).
