# API reference

Interactive docs: `/api/docs` (Swagger UI) and `/api/redoc` on any running instance. Machine-readable spec: [openapi.json](openapi.json).

All endpoints are under `/api` and require `Authorization: Bearer <token>` from `POST /api/auth/login`. The exceptions are `/api/health` and the public admin/reference-layer tiles.

## Common water-body filters (query string)

Accepted by `/water-bodies`, `/water-bodies/stats`, `/water-bodies/breakdown`, `/candidate-water-bodies`, `/tiles/waterbodies/…`, `/export`:

| Param | Example | Meaning |
|---|---|---|
| `state`, `district`, `block`, `panchayat`, `village` | `block=212` | admin unit IDs (from `/districts`, `/blocks`, `/villages`) |
| `area_min`, `area_max` | `area_min=3` | hectares (calculated, equal-area) |
| `area_class` | `1-3,3-5` | `lt0.1`, `0.1-0.5`, `0.5-1`, `1-3`, `3-5`, `gt5` |
| `road_max`, `road_min` | `road_max=500` | metres to nearest active road |
| `survey` | `not_surveyed` | `not_surveyed`, `surveyed`, `needs_verification` |
| `intervention` | `required` | `none`, `required`, `in_progress`, `completed` |
| `type` | `Tank/Pond\|Waterlogged` | source water-body type (pipe-separated) |
| `near` | `river:500,settlement:1000` | within X m of any feature of an active layer category |
| `polygon` | GeoJSON Polygon | representative point inside the drawn area |
| `cross_boundary` | `1` | only water bodies crossing an admin boundary |
| `datasets`, `ids`, `q` | `datasets=3` | dataset filter, explicit IDs, ID search |
| `cluster`, `cluster_plan` | `cluster=12` | members of one planning cluster / of any cluster of a plan |
| `loc_level`, `loc_count`, `loc_area` | `loc_level=village&loc_count=gte:50&loc_area=gte:50:ac` | only water bodies inside locations (of that level) that hold at least 50 water bodies and 50 acres: see [ANALYTICS.md](ANALYTICS.md) |

Example (from the brief): `GET /api/candidate-water-bodies?block=212&area_min=3&road_max=500&survey=not_surveyed`

## Cluster planning

Method and workflow: [CLUSTER_PLANNING.md](CLUSTER_PLANNING.md). Admin and analyst only.

| Endpoint | Purpose |
|---|---|
| `GET /cluster-plans/preview?<filters>&radius_m=1000&min_size=3&max_size=25&max_span_m=&within=block&attach_m=` | compute clusters (not saved); returns stats, cluster rows, the unclustered water bodies (largest 5,000, with the reason) and a GeoJSON of outlines + labels + unclustered points. `summary=1`: counts and route length only (for comparing settings) |
| `POST /cluster-plans?<same query>` body `{name, note?}` | compute and save as a plan |
| `GET /cluster-plans` · `GET /cluster-plans/{id}` | list plans · one plan with clusters, live progress and GeoJSON |
| `PATCH /cluster-plans/{id}` · `DELETE /cluster-plans/{id}` | rename / status (`draft`, `approved`, `archived`) · delete (assignments are kept) |
| `PATCH /clusters/{id}` | `name`, `status` (`proposed`, `approved`, `assigned`, `in_progress`, `completed`, `dropped`), `due_date`, `note` |
| `POST /clusters/{id}/assign` body `{user_id, due_date?}` | assign every member to a field worker, in visit order |
| `GET /clusters/{id}/members` | members in visit order |
| `GET /cluster-plans/{id}/export?format=csv\|geojson\|gpx\|package` | CSV of members with cluster + visit order, GeoJSON of outlines, GPX (stops + a track per cluster), or the plan file |

A run is limited to 30,000 water bodies (422 with a clear message otherwise).

## Dashboard analytics

Locations that meet a water-body count / area criterion, their vector tiles, and cluster generation jobs. Method, semantics and performance: [ANALYTICS.md](ANALYTICS.md). Admin and analyst only.

| Endpoint | Purpose |
|---|---|
| `GET /analytics/locations?<filters>&loc_level=village&loc_count=gte:50&loc_area=gte:50:ac&search=&sort=count&dir=desc&limit=50&offset=0` | one page of qualifying locations, with `total`, `totals`, `scope`, `strategy` |
| `GET /tiles/analytics/{z}/{x}/{y}.pbf?<same>` | vector tile of the qualifying locations (layer `locations`, or `points` at small scale) |
| `GET /analytics/status` · `POST /analytics/refresh[?if_stale=1]` | summary freshness, size, timings · rebuild it |
| `POST /analytics/cluster-jobs?<filters + rules>` body `{name}` | queue a cluster generation (202); rules as for `/cluster-plans/preview` plus `min_area_acres` |
| `GET /analytics/cluster-jobs[/{id}]` | recent jobs · one job with progress (`?parts=1` adds the parts) |
| `POST /analytics/cluster-jobs/{id}/run` · `/cancel` | plan the next parts (about 40 s per call; repeat until `status` is `completed`) · stop |

The grouping rules of cluster planning also take `min_area_ha`: a cluster whose water bodies add up to less than this is dropped (its water bodies are listed as not clustered with reason `area`).

## Endpoints

* `GET /api/health`: Health
* `GET /api/meta`: Meta
* `POST /api/auth/login`: Login
* `GET /api/auth/me`: Me
* `GET /api/users`: List Users
* `POST /api/users`: Create User
* `PATCH /api/users/{user_id}`: Update User
* `GET /api/states`: States
* `GET /api/districts`: Districts
* `GET /api/blocks`: Blocks
* `GET /api/panchayats`: Panchayats
* `GET /api/villages`: Villages
* `GET /api/admin-units/search`: Search
* `GET /api/admin-units/{unit_id}`: Unit
* `GET /api/admin-units/at/{lon}/{lat}`: At Point
* `GET /api/tiles/admin/{z}/{x}/{y}.pbf`: Admin Tiles
* `GET /api/water-bodies`: List Waterbodies
* `GET /api/water-bodies/stats`: Waterbody Stats
* `GET /api/water-bodies/breakdown`: Waterbody Breakdown
* `GET /api/water-bodies/by-type`: Waterbody By Type
* `GET /api/water-bodies/extent`: Waterbody Extent
* `GET /api/water-bodies/near-road`: Near Road
* `GET /api/candidate-water-bodies`: Candidates
* `GET /api/water-bodies/{wb_id}`: Waterbody Detail
* `PATCH /api/water-bodies/{wb_id}/status`: Set Status
* `GET /api/tiles/waterbodies/{z}/{x}/{y}.pbf`: Waterbody Tiles
* `GET /api/export`: Export
* `GET /api/saved-queries`: Saved Queries
* `POST /api/saved-queries`: Save Query
* `DELETE /api/saved-queries/{qid}`: Delete Query
* `POST /api/assignments`: Assign
* `GET /api/assignments`: My Assignments
* `PATCH /api/assignments/{aid}`: Update Assignment
* `POST /api/water-bodies/recompute`: Recompute
* `POST /api/datasets/upload`: Create Dataset
* `POST /api/datasets/{dataset_id}/features`: Ingest Batch
* `POST /api/datasets/{dataset_id}/finish`: Finish Import
* `GET /api/datasets`: List Datasets
* `GET /api/datasets/{dataset_id}`: Get Dataset
* `PATCH /api/datasets/{dataset_id}`: Update Dataset
* `DELETE /api/datasets/{dataset_id}`: Delete Dataset
* `GET /api/datasets/{dataset_id}/logs`: Dataset Logs
* `POST /api/datasets/{dataset_id}/reprocess`: Reprocess
* `GET /api/layers`: Layers
* `GET /api/tiles/layers/{dataset_id}/{z}/{x}/{y}.pbf`: Layer Tiles
* `GET /api/datasets/{dataset_id}/features.geojson`: Layer Geojson
* `POST /api/water-bodies/{wb_id}/surveys`: Create Survey
* `GET /api/water-bodies/{wb_id}/surveys`: List Surveys
* `POST /api/surveys/{survey_id}/photos`: Upload Photo
* `GET /api/photos/{photo_id}`: Get Photo
* `GET /api/surveys/points`: Survey Points
* `POST /api/water-bodies/{wb_id}/interventions`: Add Intervention
* `PATCH /api/interventions/{iid}`: Update Intervention
* `GET /api/cluster-plans/preview`: Preview clusters
* `POST /api/cluster-plans`: Create cluster plan
* `GET /api/cluster-plans`: List cluster plans
* `GET /api/cluster-plans/{pid}`: Get cluster plan
* `PATCH /api/cluster-plans/{pid}`: Update cluster plan
* `DELETE /api/cluster-plans/{pid}`: Delete cluster plan
* `PATCH /api/clusters/{cid}`: Update cluster
* `POST /api/clusters/{cid}/assign`: Assign cluster
* `GET /api/clusters/{cid}/members`: Cluster members
* `GET /api/cluster-plans/{pid}/export`: Export cluster plan
* `GET /api/state-packs`: List states (loaded / available), pack size, database budget
* `POST /api/state-packs/{sid}/load`: Load a state on demand (one step per call)
* `POST /api/state-packs/{sid}/unload`: Unload a state (admin; field work kept)
* `POST /api/state-packs/{sid}/build`: Build or replace a state's pack (admin)
* `POST /api/state-packs/{sid}/touch`: Mark a state as in use
* `POST /api/cluster-plans/import`: Import a plan file (.jjplan.geojson)
* `GET /api/analytics/locations`: Locations that meet a water-body count / area criterion
* `GET /api/tiles/analytics/{z}/{x}/{y}.pbf`: Vector tile of those locations
* `GET /api/analytics/status` · `POST /api/analytics/refresh`: Summary freshness and timings · rebuild
* `POST /api/analytics/cluster-jobs` · `GET /api/analytics/cluster-jobs[/{id}]` · `POST /api/analytics/cluster-jobs/{id}/run|cancel`: Cluster generation jobs
