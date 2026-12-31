# Jaljeevika Water Body GIS

A web GIS for finding, analysing and planning work on water bodies. It is live for **Bihar,
Telangana, Maharashtra, Andhra Pradesh and West Bengal** (about 8.54 lakh NWIC / SAC water bodies,
with state, district, block, panchayat and village boundaries).

*"Show water bodies in Block X that are larger than 3 ha and within 500 m of a road"*: pick the
block, type `3`, click `< 500 m`. The map, the statistics and the export update from live PostGIS
queries. Nearby water bodies can then be grouped into **work clusters** and assigned to field
workers in visit order.

```
Browser (React + MapLibre)          Vercel                          PostgreSQL + PostGIS
┌───────────────────────────┐   ┌──────────────────────┐   ┌─────────────────────────────────┐
│ map · filters · dashboard │──▶│ FastAPI  /api/*      │──▶│ waterbody · admin_unit ·        │
│ cluster planning          │   │ (Python function,    │   │ layer_feature · survey ·        │
│ import Web Worker         │   │  builds SQL only)    │   │ cluster_plan …                  │
│  KML/GeoJSON/SHP/CSV      │   │ vector tiles (MVT)   │   │ GiST indexes, ST_AsMVT, KNN     │
└───────────────────────────┘   └──────────────────────┘   └─────────────────────────────────┘
        Local computer (optional): tools/*.py  (GeoPandas / Shapely / Pyogrio bulk import)
```

* **No Docker needed.** Frontend and API deploy to Vercel; the database is any Postgres with PostGIS.
  In production three free databases (one Supabase, two Neon) sit behind one site; users see one
  app and one login (see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)).
* **Never ships all polygons to the browser.** PostGIS builds zoom-dependent vector tiles:
  clusters (z ≤ 10), points (z 11–12), polygons (z ≥ 13).
* **Every number comes from PostGIS.** Nothing is hard-coded.
* **Source data is never overwritten.** Source fields (`source_*`, `original_attributes`, `geom`)
  are kept as imported; derived fields (`calc_*`, `road_dist_m`, admin assignment, splits) sit
  beside them and can be recomputed at any time.

## Contents

| Path | What |
|---|---|
| `frontend/` | React + TypeScript + MapLibre app (Vite). `src/workers/` = streaming file parsers and the browser cluster planner |
| `backend/app/` | FastAPI app (`filters.py` = the shared filter engine, `services/` = stats, tiles, export, clusters) |
| `backend/migrations/` | PostGIS schema and functions, applied in order by `backend/migrate.py` |
| `api/index.py` | Vercel entry point |
| `tools/` | Command-line tools: import data, load boundaries, recompute derived fields, add a state, cloud setup |
| `sample_data/` | 300 real NWIC polygons of Bihar (KML) and Bihar admin boundaries (TopoJSON) for a quick start |
| `docs/` | [Architecture](docs/ARCHITECTURE.md) · [Data model](docs/DATA_MODEL.md) · [API](docs/API.md) · [Deployment](docs/DEPLOYMENT.md) · [Import pipeline](docs/IMPORT_PIPELINE.md) · [Cluster planning](docs/CLUSTER_PLANNING.md) · [Dashboard analytics](docs/ANALYTICS.md) · [States & Quick view](docs/STATE_DATA.md) |

Not in the repository, on purpose: `.env*` (passwords and keys), `data/` (raw and processed data)
and `reports/` (generated). Never commit them.

## Local setup

About 20 minutes. At the end the app runs on your computer with 300 sample water bodies of Bihar
and all of Bihar's boundaries.

### 1. Install the tools

| Tool | Version | Notes |
|---|---|---|
| Git | any | |
| Python | 3.11 or newer | tested with 3.12 |
| Node.js | 20 or newer | tested with 22 |
| PostgreSQL + PostGIS | PostgreSQL 15+, PostGIS 3 | tested with PostgreSQL 17 + PostGIS 3.6 |

PostgreSQL with PostGIS:

* **Windows:** install PostgreSQL from [postgresql.org/download/windows](https://www.postgresql.org/download/windows/),
  then add PostGIS with *Stack Builder* (it opens at the end of the installer: *Spatial Extensions → PostGIS*).
* **macOS:** [Postgres.app](https://postgresapp.com) (PostGIS included), or `brew install postgresql@17 postgis`.
* **Ubuntu / Debian:** `sudo apt install postgresql postgis`.
* **Docker (if you have it):**

  ```bash
  docker run -d --name jaljeevika-db -p 5432:5432 -e POSTGRES_PASSWORD=postgres postgis/postgis:17-3.5
  ```

### 2. Get the code

```bash
git clone https://github.com/Jaljeevika-India/graminq.git
```

```bash
cd Jaljeevika-GIS
```

### 3. Install the Python and JavaScript packages

Create a virtual environment and activate it.

```bash
python -m venv .venv
```

Windows: `.venv\Scripts\activate` · macOS / Linux: `source .venv/bin/activate`

```bash
pip install -r tools/requirements.txt
```

```bash
npm install --prefix frontend
```

`tools/requirements.txt` includes the API's own packages (`requirements.txt`), the local server
(uvicorn), the GIS import tools (GeoPandas, Shapely, PyProj, Pyogrio) and the test tools.

### 4. Create the database

```bash
createdb -U postgres jaljeevika
```

(or in `psql` / pgAdmin: `CREATE DATABASE jaljeevika;`). The PostGIS and `pg_trgm` extensions are
created by the migration in step 6, so use a user that may create extensions (locally: `postgres`).

### 5. Settings: `.env`

Copy the example and edit it:

```bash
cp .env.example .env
```

(Windows Command Prompt: `copy .env.example .env`.) For a local database only two lines matter:

```ini
DATABASE_URL=postgresql://postgres:YOUR_DB_PASSWORD@localhost:5432/jaljeevika
JWT_SECRET=a-long-random-string
```

Make a random secret with:

```bash
python -c "import secrets; print(secrets.token_urlsafe(48))"
```

The other lines of `.env.example` (Supabase poolers, `MIGRATE_DATABASE_URL`) are for the cloud
and can be left out locally. `.env` is ignored by Git: keep it that way.

### 6. Create the tables and your admin account

```bash
python backend/migrate.py --admin-email you@example.org
```

It applies every file in `backend/migrations/` in order, then asks for the admin password
(hidden, at least 8 characters). Run it again after pulling new code: it only applies new
migrations, and with `--admin-email` it resets that user's password.

### 7. Load the sample data (about a minute)

Boundaries of Bihar (1 state, 37 districts, 533 blocks, about 45,600 villages):

```bash
python tools/load_admin_boundaries.py --topojson sample_data/bihar_admin_boundaries.topojson
```

300 real water bodies:

```bash
python tools/import_dataset.py sample_data/nwic_bihar_sample_300.kml --category waterbody --name "NWIC Bihar sample (300)" --source "NWIC / SAC" --id-field id2 --type-field Name --area-field area_ha --lat-field lat --lon-field long
```

Derived fields (true area, district / block / village, boundary splits, distances):

```bash
python tools/compute_derived.py
```

### 8. Start the app

Two terminals, both in the project folder (with the virtual environment active for the API).

API on port 8000:

```bash
python -m uvicorn app.main:app --reload --port 8000 --app-dir backend
```

Website on port 5173 (it passes `/api` requests to port 8000):

```bash
npm run dev --prefix frontend
```

Open **http://localhost:5173** and sign in with the admin account from step 6. The API's
interactive docs (Swagger) are at http://localhost:8000/api/docs.

### 9. More data (optional)

* **The full Bihar water body file** (NWIC `wb_br.kml`, 152,363 polygons): the same command as the
  sample, with the file's path. It takes a few minutes; `--inspect-only` first shows its fields.
* **Roads** (OpenStreetMap), so road-distance filters work:

  ```bash
  python tools/fetch_osm_roads.py --state Bihar --out data/raw/osm_roads_bihar.geojson
  ```

  ```bash
  python tools/import_dataset.py data/raw/osm_roads_bihar.geojson --category road --name "OSM roads (Bihar)" --source "OpenStreetMap contributors" --license "ODbL 1.0" --id-field osm_id --name-field name --class-field highway
  ```

  ```bash
  python tools/compute_derived.py
  ```

* **Rivers, canals, streams and dams:** `tools/fetch_osm.py` then `tools/load_osm_water.py`
  (usage at the top of each file).
* **Another state** (village boundaries, water bodies and roads in one go): `tools/add_state.py`.
  See [docs/STATE_DATA.md](docs/STATE_DATA.md).
* Most of this can also be done in the browser: **Data Upload** (admin) streams large files in
  batches.

### Troubleshooting

| Problem | Fix |
|---|---|
| `could not open extension control file ... postgis.control` | PostGIS is not installed for this PostgreSQL. Install it (step 1) and run step 6 again. |
| `connection refused` / the page says the database is unavailable | PostgreSQL is not running, or `DATABASE_URL` in `.env` has the wrong password, port or database name. |
| `password authentication failed` | The password in `DATABASE_URL` is not the PostgreSQL user's password. |
| Port 8000 is taken | Start the API with `--port 8001` and the website with the variable `API_PORT=8001` set. |
| The map shows no water bodies | Run step 7 (all three commands), then reload the page. Zoom in: single water bodies appear from zoom 11. |
| `ModuleNotFoundError` in Python | The virtual environment is not active in that terminal (step 3). |

## Tests

```bash
python -m pytest backend/tests
```

```bash
npm test --prefix frontend
```

The backend's end-to-end tests run only when `TEST_DATABASE_URL` points at an **empty, disposable**
database (the tests write to it), for example
`TEST_DATABASE_URL=postgresql://postgres:YOUR_DB_PASSWORD@localhost:5432/jaljeevika_test`.
With `JJ_FULL_KML=path/to/wb_br.kml`, the frontend tests also stream the full 349 MB Bihar KML.

The integration suite builds two districts and imports a water body that is 70 % in one and 30 %
in the other. It then checks that the water body is **counted once** and its **area is split
7 : 3**. It also covers repair of a bow-tie polygon, reporting of a missing geometry, flagging of
a duplicate ID, road distance, the combined candidate filter, tiles, all export formats, surveys,
cluster planning and role restrictions.

## Screens

Login · **Dashboard** (find the states, districts, blocks, villages that hold at least N water bodies or A acres, with the map, a searchable table and cluster generation; see
[docs/ANALYTICS.md](docs/ANALYTICS.md)) · **Map Explorer** (area cascade, filters, KPIs, clickable charts, layers, drawing) ·
**Explorer** (table) · **Water body details** (source vs derived, splits, surveys, photos,
interventions, navigation) · **Candidate finder** (rule-based, save queries, assign field work) ·
**Cluster planning** (group nearby ponds into work clusters, plan a whole state district by
district, save plans, assign whole clusters in visit order; see
[docs/CLUSTER_PLANNING.md](docs/CLUSTER_PLANNING.md)) · **Quick view** (look at any KML / GeoJSON
in the browser without uploading it) · **Export** (CSV / KML / GeoJSON of the current filter) ·
**Data upload** · **Layer management** · **Admin** (datasets, import logs, users, recompute,
state data) · **My work** (field workers).

Roles: **Admin** (upload, delete/reprocess, users), **GIS Analyst** (analyse, export, plan,
assign), **Field Worker** (assigned water bodies only, navigate, survey, photos).

**Nationwide base layers.** Roads, rivers, canals, streams, railways and wetlands are drawn for
all of India from free OpenStreetMap vector tiles (OpenFreeMap), in the browser. They need no
upload, no database space and no server load. The database only holds what the app counts or
measures.

## Deploy to Vercel

Import the repository in Vercel (framework preset "Other"; `vercel.json` sets everything), add
`DATABASE_URL` (for Supabase: the **transaction pooler**, port 6543), `JWT_SECRET` and the state
pack settings as environment variables, then deploy. On Vercel, if a setting is missing or
unsafe, the API answers every request with an error that names the setting to fix. Details, including the free-plan limits, state
packs and the three-database setup: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Notes for the original Jaljeevika laptop

`start_demo.bat` and `stop_demo.bat` start and stop everything on the laptop the app was built on:
a portable PostgreSQL 17 + PostGIS 3.6 in `D:\Jaljeevika\pgsql` with its data in
`D:\Jaljeevika\pgdata`, on port **5440** (no admin rights, not a Windows service). The paths are
fixed in the files; on another computer follow [Local setup](#local-setup) instead. In
PowerShell run it as `& ".\start_demo.bat"`.

## Findings from the real Bihar dataset

* 152,363 MultiPolygons, EPSG:4326, 0 duplicate IDs, 17 multipart, 256 with holes.
* **9 invalid geometries** (ring self-intersection): repaired with `make_valid`, logged.
* **The source `area_ha` is about 3.9 % lower than the true area.** SAC computed it in EPSG:7755
  (a conformal Lambert projection), which under-reports area by about 3.8 % across Bihar. This app
  computes area in EPSG:6933 (equal-area, < 0.02 % error). It keeps the source value alongside and
  uses the calculated one for filters. Near thresholds this matters: counts of "> 3 ha" by source
  area and by true area differ.
* The Bihar admin boundary layer (from the Bihar Waterbody Atlas) has **37 districts; Arwal is not
  separate** (it appears merged with Jehanabad). Replace the layer when official LGD boundaries
  are available.

## License and data

The code is released under the [MIT License](LICENSE). The water body data (NWIC / SAC), boundaries and
survey records are **not** part of this repository and keep their own terms; the Jaljeevika name and logo are
not covered by the MIT License. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before sending changes.
