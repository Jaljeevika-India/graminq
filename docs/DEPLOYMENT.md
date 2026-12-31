# Deployment (Vercel + Supabase, no Docker)

## 1. Database: Supabase

1. Create a project at https://supabase.com. Choose region **South Asia (Mumbai)** and set a
   strong database password.
2. Enable PostGIS: **Database → Extensions → postgis → Enable**. The migration also runs
   `CREATE EXTENSION postgis`, which works for the `postgres` user.
3. **Project Settings → Database → Connection string** gives two URLs you need:
   * **Transaction pooler** (port **6543**) → `DATABASE_URL`, used by Vercel.
   * **Session pooler** (port **5432**) → `MIGRATE_DATABASE_URL`, used for migrations and bulk
     imports from your computer.
4. Put both, plus `JWT_SECRET`, in `.env` (see `.env.example`). Then:

```bash
python backend/migrate.py --admin-email you@jaljeevika.org --admin-password 'strong password'
```

## 2. Load data

See the README for the steps: boundaries, then water bodies, then roads, then
`compute_derived.py`. Alternatively, sign in to the deployed app as admin and use **Data Upload**.

## 3. Vercel

1. Push this folder to a GitHub repository.
2. Vercel → **Add New Project** → import the repository. Leave "Framework Preset: Other"; all
   settings come from `vercel.json`:
   * build: `npm run build --prefix frontend` → `frontend/dist`
   * API: `api/index.py` (Python function, 60 s, 1 GB) serves every `/api/*` route
   * all other paths fall back to `index.html` (client-side routing)
3. **Settings → Environment Variables**: `DATABASE_URL` (transaction pooler URL) and
   `JWT_SECRET` (a long random string: `python -c "import secrets;print(secrets.token_urlsafe(48))"`),
   plus `PACK_STORAGE=supabase`, `SUPABASE_URL` and `SUPABASE_SERVICE_KEY` for state packs.
4. Deploy. Open `https://<project>.vercel.app/api/health`; it should report the PostGIS version.
   If a variable is missing or still a laptop default (a JWT secret under 32 characters, a
   `localhost` database, the session pooler port 5432, local pack storage), every `/api` request
   answers **503** naming the variable to set — the values are never shown. Set it and redeploy.

The Vercel Hobby plan is free for non-commercial use. For an organisation, Vercel's terms may
require the Pro plan. Netlify, Render or any VM also work: the frontend is static files and the
API is a standard ASGI app (`uvicorn app.main:app`).

## Staying on the free plan (500 MB)

Three things keep the online database small. There's no need to pay until the data outgrows them.

1. **Base layers come from tiles, not the database.** Roads, rivers, canals, streams, railways
   and wetlands are drawn for all of India from free OpenStreetMap vector tiles in the browser.
2. **Every upload is compacted.** The browser upload and the CLI both remove repeated outline
   points and detail below `compact_tolerance_m` (0.5 m), which cuts about 40 % of points in
   the NWIC data while area changes by about 0.06 %. Attributes with one value across the
   dataset (state, agency…) are stored once, and empty attributes are not stored. Everything
   else stays as uploaded. Admin boundaries are never simplified. Upload KML as **KMZ** to cut
   the file itself about 5× (Bihar: 349 MB KML → 69 MB KMZ).
3. **The online copy leaves out the road and stream networks.** Every water body keeps the
   road, river and canal distances computed locally from the full networks.

```bash
python tools/compact_data.py                           # once, for data loaded before compaction existed
python tools/make_cloud_db.py                          # build the compact copy locally and print its size
python tools/make_cloud_db.py --skip-build --push-env .env.cloud   # load it into Supabase
```

`.env.cloud` holds `MIGRATE_DATABASE_URL` (Supabase **session pooler**, port 5432). You write
this file yourself. The copy is marked `frozen_distances = road`, so a recompute online keeps
the road distances. New water bodies uploaded online get their road distance when they are
recomputed on the full local database and the copy is pushed again. Their river and canal
distances work online directly, because rivers and canals are included.

### Several states

Every state stays available online as a **state pack** in Supabase Storage (1 GB free) and is
loaded into the database while it is used. Packs are written in compact form and states are
prepared on this computer (STATE_DATA.md, *Adding a state* and *Compact packs*):

```bash
python tools/add_state.py --state Maharashtra ...    # boundaries, water bodies, roads, distances, pack
cloud.bat state-push Maharashtra                      # pack -> storage, state listed online (unloaded)
```

When a state is opened and the database would pass `db_budget_mb` (430 MB), the state used least
recently is unloaded first. If that state was used in the last 10 minutes, an admin or analyst is
asked first; field work is never removed. For all states loaded at the same time, use a paid plan,
or give states their own databases (next section).

### One site, several databases (all states loaded all the time)

Free databases are small, so the states are kept in more than one, but people use **one site, one login**:
`jaljeevika-gis.vercel.app`. Each database has its own deployment of the same app next to it (a page makes many
database trips); the main site answers every request and passes those about another database's states to that
deployment, or asks every database and joins the answers (the state list, search, "all states", exports, a map
tile on a border). See `backend/app/federation.py`.

| Database | Deployment (functions) | States |
|---|---|---|
| Supabase free, Tokyo (500 MB) | `jaljeevika-gis` (hnd1): the site everyone uses | Bihar (with its field work), Telangana |
| Neon free, us-east-2 Ohio (1 GB, `db_budget_mb` 900) | `jaljeevika-mh-mp` (cle1), answers behind the main site | Maharashtra |
| Neon free, ap-southeast-1 Singapore (1 GB, `db_budget_mb` 900) | `jaljeevika-ap-wb` (sin1), answers behind the main site | Andhra Pradesh, West Bengal |

Madhya Pradesh was taken offline on 2026-10-07 to make room (no field work had been done there). Its data and
pack stay on the laptop: `cloud.bat --env .env.<db> state-push "Madhya Pradesh"` and `state-load` bring it back.

How a request finds its database: ids carry their state (water bodies, boundaries, layer features: block
`id // 10,000,000`; datasets `id // 1000`); rows made online in another database (plans, surveys, photos,
assignments, interventions) are numbered from that database's own range: 1,000,000,000 in Ohio, 1,100,000,000 in
Singapore (`ids-from` picks the next free range, `join-main` records it as `online_from`). Every deployment has the main
site's login secret and the same users: a user added or changed on the main site is copied at once
(`replicate_user`). The other deployment keeps its states loaded and has no pack storage (`PACK_STORAGE=none`).

Adding a database (any Postgres with PostGIS: Supabase or Neon, free plans):

1. Create it and put its connection string into a settings file in the project folder, one line:
   `DATABASE_URL=postgresql://...` (Supabase: Connect → Transaction pooler, port 6543; Neon: Connect, either
   string: the pooled one is worked out). The commands below work out the direct address from it.
2. `cloud.bat --env .env.neon migrate` (tables), `cloud.bat --env .env.neon users-copy` (the main site's logins),
   `cloud.bat --env .env.neon ids-from` (online rows from the next free range), `cloud.bat --env .env.neon state-push
   "<State>"` (lists the state there only; its pack goes to the main site's storage, or is already there). Several states in one database: raise
   `db_budget_mb` there first (`cloud.bat --env .env.neon query "UPDATE app_setting SET value = '900' WHERE
   key = 'db_budget_mb'" --write`), or loading the second state unloads the first.
3. `cloud.bat --env .env.neon state-load "<State>"` from this computer (packs come from the main site's storage).
4. `vercel project add <name>`, `python tools/vercel_env.py --env .env.neon --project <name>` (its database, no
   pack storage, the main site's login secret; values are never shown), then deploy from a folder linked to that
   project: `vercel link --yes --project <name>` and `vercel deploy --prod --yes --regions cle1` (Neon Singapore:
   `sin1`; a Supabase database in Tokyo: `hnd1`). Link the folder back to `jaljeevika-gis` afterwards, so the next
   deploy of the main site goes to the main site.
5. `cloud.bat --env .env.neon join-main https://<name>.vercel.app` (writes REMOTE_SITES into `.env.cloud`:
   its states, their map boxes, its address), then `vercel_env.bat` and deploy the main site.

A pack is built with every state loaded, so a few ponds near a border lie in, or share their area with, a
neighbouring state. In a database without that neighbour those links are left out when loading (Telangana:
11, Madhya Pradesh: 47): such a pond counts as outside mapped areas there, and a state's numbers are the same
whether it is chosen alone or with others.

## Database size

Measured and estimated storage for Bihar (before compact packs; see STATE_DATA.md for the
compact numbers):

| Data | Rows | Approx. size |
|---|---:|---:|
| NWIC water bodies (polygons + attributes + indexes) | 152,363 | 250–300 MB |
| Admin boundaries (state → village) | 46,205 | ~50 MB |
| OSM roads, all motorable classes incl. residential | ~800,000 | 300–400 MB |

The Supabase free tier (500 MB) holds the water bodies and boundaries. **It does not hold the
full road network as well.** Choose one of these:

1. **Major and rural roads only**: import only `motorway` … `tertiary` + `unclassified`,
   leaving out `residential` (`fetch_osm_roads.py`, edit `ROAD_CLASSES`). This is usually the
   network that matters for field access, and it is a fraction of the size.
2. **Supabase Pro** (8 GB, US $25/month) or a small VM running PostgreSQL + PostGIS
   (~US $5–10/month) for the full network and future states.

Check usage at any time:

```sql
SELECT relname, pg_size_pretty(pg_total_relation_size(oid)) FROM pg_class
WHERE relname IN ('waterbody', 'admin_unit', 'layer_feature', 'waterbody_admin_split') ORDER BY 1;
```

## Dashboard analytics: what a deploy needs

Migrations 020 and 021 add the pre-aggregated summary the Dashboard reads, its change counter, and the cluster job table. Run `python backend/migrate.py` against **every** database
before deploying the code that uses them (`cloud.bat --env .env.neon migrate` for the others), as for any migration. Migration 021 builds the summary once
(about 30 s per million water bodies; ~12 MB for Bihar and Telangana of the 500 MB Supabase budget). Later changes mark it out of date and the Dashboard rebuilds it in the
background; until then it counts live, slower but never wrong. For a database serving other states, run `cloud.bat --env .env.<site> ids-from` again so cluster jobs made there
are numbered in that database's range. Method and operation: [ANALYTICS.md](ANALYTICS.md).

Migration 022 adds `jj_assign_panchayats()`, which gives water bodies their gram panchayat without redoing the road / river / canal distances (`tools/assign_panchayats.py`).
**Gram panchayat boundaries are not part of a deploy**: they are loaded into each database separately (see *Loading gram panchayats* in [ANALYTICS.md](ANALYTICS.md)),
and 78,000 polygons are large. Check the database's size budget first (the Supabase free tier is 500 MB) and load them simplified, or only for the states that database serves.

## Updating

* Code: push to GitHub and Vercel redeploys.
* Schema: `python backend/migrate.py`. SQL files are applied once; `*functions*.sql` is re-applied
  every time so function fixes roll out.
* After new boundaries or roads: Admin → GIS settings → **Recompute all water bodies**, or
  `python tools/compute_derived.py`.

## Command line for the online database (`cloud.bat`)

`cloud.bat` (or `python tools/cloud_cli.py`) works on the Supabase database and storage using
`.env.cloud`. Run `cloud.bat --help` for the full list.

```bash
cloud.bat status                         # connection, size of 500 MB, row counts
cloud.bat keys                           # update the database password / secret key (hidden prompts)
cloud.bat list waterbody --limit 5 --columns id,source_id,analysis_area_ha
cloud.bat get dataset 2
cloud.bat insert saved_query "{\"name\": \"Big ponds\", \"filters\": {\"area_min\": 3}}"
cloud.bat update dataset 2 "{\"is_active\": false}"
cloud.bat delete saved_query 7
cloud.bat query "SELECT calc_district_id, count(*) FROM waterbody GROUP BY 1"   # read-only
cloud.bat users | user-add <email> "<name>" field | user-password <email> | user-disable <email>
cloud.bat states | state-load Bihar | state-unload Bihar | state-build Bihar
cloud.bat storage-ls 1/
```

Changes ask for confirmation (`--yes` skips it). `query` is read-only unless you add `--write`.
Passwords are always typed at a hidden prompt, never on the command line.

First-time setup: `setup_cloud.bat` asks for the password and secret key, then creates the
tables, uploads the compact data and uploads the state packs.
