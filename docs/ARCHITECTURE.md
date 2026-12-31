# Architecture

```
User ─▶ React + MapLibre (Vercel static) ─▶ FastAPI /api (Vercel Python function) ─▶ PostgreSQL + PostGIS (Supabase)
```

## Why this shape

* **All heavy GIS work runs inside PostGIS**: validation and repair (`ST_MakeValid`, the same
  GEOS algorithm as Shapely's `make_valid`), reprojection, area in an equal-area CRS,
  point-in-polygon admin assignment, boundary intersection, KNN road distance and vector-tile
  generation (`ST_AsMVT`). The API is a thin SQL builder with no GDAL, so it fits comfortably in
  a Vercel Python function.
* **The browser never receives the whole dataset.** Water bodies reach it as vector tiles:

  | Zoom | Tile layer | Content |
  |---|---|---|
  | ≤ 10 | `clusters` | grid clusters (count, area) built from representative points; the grid is aligned to tile edges so a cluster never splits across tiles |
  | 11–12 | `points` | one point per water body |
  | ≥ 13 | `polygons` + `points` | actual polygons (points keep ponds smaller than a pixel visible) |

  Filters travel in the tile URL, so the map shows exactly what the dashboard counts.
* **One filter engine** (`backend/app/filters.py`) produces the SQL `WHERE` clause for stats,
  lists, tiles, candidates and exports. New spatial filters are one registered function each. For
  example, `near=river:500` is implemented as `ST_DWithin` against any active river layer.

## Performance with 50k–150k+ water bodies

* GiST indexes on `geom`, `rep_point` (tiles transform it to web mercator on the fly), admin geometries and road `geom_m`,
  plus B-tree indexes on every filter column (admin IDs, area, road distance, status).
* Derived values (area, admin IDs, road distance) are **precomputed**, so the common filters are
  indexed comparisons rather than spatial joins per request.
* Tiles simplify admin boundaries to half a pixel before clipping. MVT quantisation
  (`ST_AsMVTGeom`) limits polygon detail per zoom level. Admin and reference-layer tiles are
  public and cached at Vercel's CDN (`s-maxage=86400`).
* Lists are paged; exports are keyset-paged (`after_id`).
* **Overview clusters come from a precomputed grid** (`waterbody_grid`, rebuilt by `jj_refresh_grid()` after
  imports, state loads and recomputes). A grid cell has one row per state / district / block, so the map
  without a filter, or with only states / districts / blocks chosen, reads the grid instead of counting
  ponds per tile. Any other filter (village, area, survey, …) clusters live. The map's fit-to-data box
  (`/water-bodies/extent`) is read from the grid the same way, and is at most one cell (~6 km) larger
  than the ponds.
* **Statistics are worked out once per data version** (`app/cache.py`, migration 017). Statement triggers
  on every table behind a statistic add one row per changing transaction to `data_change`, and the version
  is the sum of those rows. `stats`, `breakdown`, `by-type` and the exact `extent` are kept in `api_cache`
  (an unlogged table) with the version they were worked out at. A kept answer is served only while that
  version is current, so any survey, status change, import, assignment or state load is reflected at once.
  The response header `X-Cache: hit|miss` shows which happened.
* **On the Supabase free plan** the database machine has 0.5 GB of memory and its disk slows down once its
  daily allowance of fast reads is used up (loading a state uses much of it). A busy pool answers
  `503 {"busy": true}` with `Retry-After`, and the browser repeats a read once. The dashboard asks for every
  chosen unit's outline in one request (`/admin-units/outlines?ids=…`), and every chosen block's panchayats
  and villages in one request each.

## Large-file imports without a job server

Vercel functions accept at most 4.5 MB per request and run for a limited time, so a 349 MB KML
cannot be uploaded in one request. Instead:

1. The **browser Web Worker** streams the file (`Blob.stream()`) through an incremental parser
   (`frontend/src/workers/parsers.ts`: KML placemark scanner, GeoJSON feature scanner,
   Shapefile via shpjs with `.prj` reprojection, CSV/Excel lat-lon or "Location" column). It
   inspects the file first: feature count, geometry types, CRS, attributes, ID uniqueness, area
   fields.
2. It posts **batches** of ≤ 800 features / 2.5 MB (3 in parallel, retried on failure) to
   `POST /api/datasets/{id}/features`. Each batch is one transaction that runs
   `jj_ingest_features()` followed by `jj_derive_waterbodies()`.
3. `POST /api/datasets/{id}/finish` finalises counts and the admin hierarchy and writes the
   import report.

The page stays responsive, because the parsing happens off the main thread. Parsing the full
Bihar KML takes ~10 s of the total. The Python CLI (`tools/import_dataset.py`, GeoPandas +
Pyogrio/GDAL + Shapely) is the alternative for bulk loads from a computer: it uses `COPY` and
chunked derivation.

## Security

JWT bearer tokens (HS256, `JWT_SECRET`), bcrypt password hashes, role checks on every route.
Field workers are restricted server-side to their assigned water bodies, including stats and
tiles. Every SQL value is a bound parameter; identifiers come only from whitelists.
