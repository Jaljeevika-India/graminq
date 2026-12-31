# Dashboard analytics

**Dashboard** (side menu → *Dashboard*, for Admin and GIS Analyst) answers questions such as:

* *Which villages hold at least 50 water bodies?* · *Which blocks hold at least 500?* · *Which districts hold at least 2,000?*
* *Which villages have at least 50 acres of water bodies?* · *Which districts have 1,000 acres or more?* · *Which gram panchayats have 100 to 500 acres?*
* Both at once, inside the places you choose: *Bihar, these three districts, villages with at least 50 water bodies **and** at least 50 acres.*

The answer is a table, a map and five key figures that all follow the same filters, and it can be turned into **work clusters** (see
[Cluster generation](#cluster-generation)).

## Using it

Two steps across the top of the page, then the answer:

1. **Where**: State, District, Block, Village (and Gram panchayat, once boundaries are loaded). Leave a lower box empty to mean everything inside the higher one. Choosing here updates the page at once.
2. **What**: one sentence to fill in, *Show [villages] with at least [50] water bodies and at least [50] [acres]*, then **Search**. Typing changes nothing until you press Search.
   **More options** holds the rest: a maximum, a range, an exact number, hectares or km², and the water-body filters (size, survey status, distance to a road).
   **Reset all** clears everything.

Under the filters: one sentence with the answer (*"156 of 27,370 villages have at least 50 water bodies and at least 50 acres in 1 state. Together they hold 11,098 water bodies."*),
five figures, the map, the table (click a row or a place on the map: the other follows) and, folded away until you want it, **Make clusters from these results**.
On a phone the filters fold into one line that shows what is set.

## What is counted

| | Rule |
|---|---|
| **Aggregation level** | State, district, block / taluka, gram panchayat or village. Criteria are checked **per location of that level**: a district qualifies on its own water bodies, not on its villages' (so *at least 8 water bodies* can be met by a district while no village meets it). The page says this in words under the sentence. |
| **Count** | A water body is counted once, in the location that holds its representative point (the rule of the Map page and `/water-bodies/stats`). |
| **Total area** | The **sum** of the areas of the water bodies in the location, never the size of one pond. A pond that crosses a boundary shares its area between the locations it touches (`waterbody_admin_split`), so a district's figure is the same on the Dashboard and in the Map page's *Water bodies by district* chart. |
| **Eligible** | A location with at least one water body whose count **and** area satisfy every criterion that is set. Locations with no water body are not listed. |
| **Units** | Acres are the main unit. Hectares and km² are offered (1 ha ≈ 2.47105 acres, 1 km² ≈ 247.105 acres). Areas are stored in hectares and converted at the edge. *Exactly* compares the area as shown, to two decimals. |
| **Conditions** | Any, minimum (at least), maximum (at most), exactly, greater than, less than, between (both ends included). Counts are whole numbers; negative, non-numeric and reversed ranges are refused with a message. |
| **Water-body filters** | *Advanced* narrows which water bodies are counted **before** the criteria are checked: at least N acres each, survey status, distance to a road. ("Villages with at least 50 **not yet surveyed** water bodies"). |

Things the data does not hold, said plainly:

* **Gram panchayat boundaries are a separate load**: the village files carry no panchayat, so a database has none until a boundary layer is loaded
  (see *Loading gram panchayats* below). Until then the panchayat level lists nothing and says how to load them. Nothing is guessed from names.
* A handful of water bodies lie outside every mapped village (a very large lake can be one of them). They are in the state and district figures
  and in the headline totals, but in no village row.
* The data puts a few ponds on a state border in one state while their village belongs to the neighbour. State and district rows follow the pond,
  village rows follow the village, so the two can differ by those few ponds (1 of 395,907 in West Bengal).
* "Eligible blocks / villages" of a district row means the blocks / villages **that hold water bodies** (matching the water-body filters), because a
  threshold written for districts cannot meaningfully be applied to its villages.


## Loading gram panchayats

A gram panchayat is a polygon in its own right, like a block or a village: it has to come from a boundary file. Nothing here is derived from
village names, and the village files the app holds carry no panchayat. Which block, district and state a panchayat belongs to is worked out
from where it lies, so load the state, district and block boundaries first.

**The data used so far** is the Local Government Directory (LGD) gram panchayat layer from the Bharatmaps service, republished as one file for
India by [ramSeraph/indian_admin_boundaries](https://github.com/ramSeraph/indian_admin_boundaries/releases/tag/panchayats) (`LGD_panchayats.parquet`, about
435 MB, CC0 1.0: credit LGD / Bharatmaps and DataMeet). It leaves out Himachal Pradesh, Jammu and Kashmir, Sikkim, Meghalaya, Mizoram, Manipur, Nagaland and
Arunachal Pradesh. It is not complete for the states it covers: for the six states held here it has 78,565 panchayats (Bihar 7,877, Maharashtra 27,352,
Madhya Pradesh 21,616, Andhra Pradesh 10,310, Telangana 8,154, West Bengal 3,256), and Telangana in particular has areas with none. A water body in such an area
gets the nearest panchayat within `admin_nearest_max_m`, or none.

1. **Download** the file into a folder of its own, and cut it down to the states you hold (one polygon per panchayat; rows without an LGD code are towns and
   municipal areas and are left out; a panchayat the file holds in several parts is merged):
   `python tools/prepare_lgd_panchayats.py --file <LGD_panchayats.parquet> --out <panchayats.gpkg> --states "Bihar,Maharashtra,..."`
2. **Load the boundaries**: `python tools/load_admin_boundaries.py --file <panchayats.gpkg> --level panchayat --name-field name --code-field code --name "Gram panchayats (LGD)" --source "..."`.
   (An administrator can also use *Data Upload*, category **Administrative boundaries**, level **Panchayat**.)
3. **Give the water bodies their panchayat**: `python tools/assign_panchayats.py`. This does only the panchayat part of the full recompute (same rules: the panchayat
   holding the pond's centre; a pond across a boundary shares its *area*), so it does not redo the road / river / canal distances. On a database that holds the road
   network the full recompute (*Data Upload* → **Recompute now**, `tools/compute_derived.py`) takes hours for the same result; on a compact online database,
   where distances are frozen, it is fine.
4. **The Dashboard rebuilds its summary by itself** the next time it is opened (changing the water bodies marks it out of date). *Admin* → GIS settings →
   *Rebuild summary now* does it at once.

For any other source (a state's own panchayat shapefile, say) skip step 1: the file needs one polygon per panchayat and a name column; a code column is optional.

What then works, all covered by `backend/tests/test_panchayat.py` on a small known world (including that step 3 gives exactly the answer of the full recompute):

* the **Gram panchayat** box in *Where* fills with the panchayats of the chosen blocks, and a chosen panchayat narrows the page, the map and the
  water-body lists to it;
* the level **Gram panchayats** counts water bodies per panchayat by the same rule as every other level (a pond counts once, in the panchayat
  holding its centre; a pond across a boundary shares its *area* between the panchayats it touches). Choosing places (state, district, block or
  panchayat) uses the pre-aggregated summary, with the same answer as the live count;
* village rows show the panchayat they sit in, and a cluster job can judge criteria per panchayat and keep clusters inside one.

Size: the boundaries are large (the source polygons are far more detailed than the village outlines held here). Check the database's size budget before loading
them into an online database (see [DEPLOYMENT.md](DEPLOYMENT.md)).

## Criteria in the URL

Every endpoint that takes water-body filters (list, statistics, vector tiles, export, cluster planning) also takes the criteria, so the map, the
numbers and the cluster jobs cannot disagree about what qualifies:

```
loc_level=village                 where it is evaluated: state | district | block | panchayat | village
loc_count=gte:50                  gte | lte | gt | lt | eq | btw      (btw:10:50)
loc_area=gte:50:ac                the same, with a unit at the end: ac (default) | ha | km2   (btw:100:500:ac)
```

With criteria set, a water-body request returns only water bodies **inside** the qualifying locations. Without a threshold `loc_level` only chooses
what the table lists. The page keeps all of it in the address, so a view can be bookmarked and shared (and the Map Explorer and Cluster Planning open on the same selection).

## API

All under `/api`, Admin and GIS Analyst only. Details and parameters: `/api/docs`.

| Endpoint | Purpose |
|---|---|
| `GET /analytics/locations?<filters>&loc_level&loc_count&loc_area&search&sort&dir&limit&offset` | One page of qualifying locations with name, parents, count, area (acres and ha), average, villages / blocks that hold water, coordinates and bounding box; `total` (all matching), `totals` (their water bodies, area, villages), `scope` (everything in the chosen places, before the criteria), `strategy` (`summary` / `live`), `level_available`, `ms`. `search` is part of a name (not `q`, which is the water-body name filter); `sort` = name · count · area · avg · state · district · block · villages; `limit` ≤ 2,000 |
| `GET /tiles/analytics/{z}/{x}/{y}.pbf?<same>` | Vector tile of the qualifying locations: polygons (points where polygons would be too many), each with count and acres, so popups need no request |
| `GET /analytics/status` · `POST /analytics/refresh[?if_stale=1]` | Is the summary current, its size and build time, query timings · rebuild it (admins always; the Dashboard asks `if_stale=1` in the background) |
| `POST /analytics/cluster-jobs?<filters + rules>` body `{name}` | Queue a cluster generation (202). Rules: `radius_m`, `min_size`, `max_size`, `max_span_m`, `within`, `attach_m`, `min_area_acres` |
| `GET /analytics/cluster-jobs` · `GET /analytics/cluster-jobs/{id}[?parts=1]` | Recent jobs · one job with progress |
| `POST /analytics/cluster-jobs/{id}/run` · `/cancel` | Plan the next parts (about 40 s of work per call) · stop |

Errors are plain sentences with the status that fits: 422 for a criterion that makes no sense (*"Total area: the minimum (50) is larger than the maximum (10)"*),
504 when a query passes its time limit (*"narrow the filters"*), 503 when the database is busy.

## How the numbers are made fast

A village-level answer for all six states reads 1,000,000 water bodies. Doing that per click is not an option, so:

1. **`admin_wb_summary`** (migration 020) holds one row per location that has water bodies: count, area, and how many villages / blocks of it hold water.
   It is built by `jj_refresh_admin_summary()` (about 30 s for 1,000,000 water bodies on a laptop) with exactly the counting rules above.
   When only *places* are chosen (state, district, block, village) the table is read from it: **7–20 ms for districts, 0.1–0.5 s for blocks, 0.3–0.9 s for
   all 146,000 villages** (measured on the full six-state data). Names are joined for the 50 rows of a page only.
2. **A live count** (the same SQL rules over the selected water bodies) is used for everything else: water-body filters, a place deeper than the level,
   or a summary that is out of date. It takes 0.5–9 s depending on the size of the selection, and its answer is kept per data version.
3. **The summary can never be silently wrong.** `summary_change` (statement triggers on the tables it is made of; *not* on survey or status updates)
   counts changes; the summary remembers the count it was built at. While they differ the API counts live, and says so (`strategy: live`, and a
   "Refreshing counts…" badge). The Dashboard then asks for a rebuild in the background; it is idempotent, takes an advisory lock so two
   visitors do not both rebuild, and is not retried for ten minutes after a failure. A statement that changes no row still marks it out of
   date (a harmless false alarm that costs one background rebuild). The rebuild gets 55 s in a deployed function (which stops at 60 s) and 10 minutes
   anywhere else. Six states with gram panchayats take 70–90 s, so a database that large and deployed never finishes the lazy rebuild and keeps counting
   live: rebuild it from a terminal after loading data (`SELECT jj_refresh_admin_summary();`, or Admin → GIS settings on a server with no 60 s limit).
4. **Both ways give the same rows.** Checked row by row on the real data (state, district, block for six selections; villages for the common pages)
   and against `/water-bodies/breakdown` (Bihar, Maharashtra and West Bengal districts; the villages of Madhubani): no differences. Gram panchayats
   differ by a few border water bodies: in Bihar the summary holds 1,52,108 and the live count 1,52,101, the 7 being water bodies in a Bihar
   panchayat whose own state is a neighbour's (the summary counts what a panchayat holds, the live count only the water bodies of the chosen state).
5. **For the map**, the qualifying locations are read once per tile from the summary, or, when the summary cannot answer, from a live count kept in
   `analytics_eligible` per data version. The first tile of a view counts; the other ten wait for it on an advisory lock and then read the result.
   Water-body tiles use the same criteria through the shared filter, as a condition on the water body's location.

Other measures: server-side sorting, search and paging (never more than a page crosses the network); a time limit per query (25 s, `ANALYTICS_TIMEOUT_MS`)
well inside a serverless function's 60 s; answers kept per data version (`X-Cache`), `Server-Timing` on the table answers; a newer request cancels the older one
in the browser (typing in search does not queue requests); dropdowns render only the rows in view, so a state's 45,000 villages open instantly; vector tiles
instead of GeoJSON, capped at 4,000 locations per tile; timings of the last 300 requests (median, 95th percentile, slowest, how many were slow) on
*Admin → GIS settings → Dashboard analytics*, and slow queries (> 3 s) are logged as warnings.

Existing indexes already cover the pond-side filters (`calc_state_id`, `calc_district_id`, `calc_block_id`, `calc_village_id`, area, road distance); migration 020 adds
indexes on the summary and `admin_unit (level, state_id)`. The summary is about 150,000 rows for the six states (35 MB with its indexes; roughly 12 MB for Bihar and Telangana on the Supabase database, which counts against its 500 MB). It is rebuilt where it is used, not shipped in state packs.

## Cluster generation

*Dashboard → Cluster generation* turns the water bodies of the qualifying locations into clusters. It reuses the cluster-planning engine
([CLUSTER_PLANNING.md](CLUSTER_PLANNING.md)) and its rules component, so the result is an ordinary **draft cluster plan**: approve it, assign clusters to
field workers, plan routes, export CSV / GeoJSON / GPX / the Excel village sheet, all as before.

| Setting | Meaning |
|---|---|
| Name | The plan's name |
| Distance between water bodies (`radius_m`) | Two water bodies closer than this are linked, also through others (50 m to 20 km) |
| Smallest / largest cluster (`min_size`, `max_size`) | Water bodies per cluster (largest empty: no limit) |
| Minimum combined area (`min_area_acres`) | **New.** A cluster whose water bodies add up to less than this is not made; they are listed as *not clustered, reason: area* |
| Widest cluster (`max_span_m`) | Largest distance between two members, i.e. the **diameter**. A radius limit R is the same as a diameter limit of 2R |
| Boundary rule (`within`) | Clusters stay inside one village, gram panchayat, block or district (or none) |
| Left-overs (`attach_m`) | Join unclustered water bodies to a nearby cluster with room |
| Road proximity | Choose it as the water-body filter *Distance to a road*: only water bodies near a road are clustered |
| Scope | The chosen places, water-body filters and criteria. At least one state (or deeper) must be chosen: a job plans one region at a time |

**Why this method.** Clusters are found by density (DBSCAN on each water body's centre point, in metres of the UTM zone of the area) and then cut to
the size, width and area limits by repeated 2-means splits, inside the boundary rule. Alternatives, and why not: *k-means / k-medoids* need the number
of clusters in advance and force every pond into one, so a far-away pond distorts a cluster; *hierarchical* grouping needs memory growing with the square
of the number of ponds (30,000 per part); *HDBSCAN* copes with uneven density but cannot promise size or width; *grid cells* are fast but cut clusters along
arbitrary lines. Known weaknesses, handled openly: one distance fits uneven density only roughly (presets for dense and scattered villages), long
chains of ponds are why the limits exist, and distances are straight-line, not by road.

**Asynchronous by design, without new infrastructure.** The API runs as serverless functions that end with the request, and the project has no queue or worker
(adding one needs a reason; there is none, see below). A job therefore lives in the database (`analytics_job`) and is worked through in **parts** (a district, or a
block of a district that is too big for one run: the same split as *Plan the whole state*). `POST …/run` plans as many parts as fit in about 40 s and returns the
progress; the page repeats it and shows the percentage, the part in hand and the time left, with *Cancel*. Each part is **claimed** in a short transaction, planned with no
lock and no transaction held (it takes seconds and uses its own connections), and **stored** in a second short transaction that checks the claim is still its own; a part's
clusters and its "done" mark are one transaction, so nothing is planned twice. Two browsers calling `run` at once simply take different parts (a request that finds
every remaining part claimed waits a few seconds and reports); *Cancel* never waits for a part (the part that was being planned is discarded); a runner that dies leaves a claim that
expires after two minutes and is taken over; a database error part-way (a busy pool, a dropped connection) ends that request but not the job: the part is given back and
*Resume* continues. A part that cannot be planned for its own reasons (too many water bodies in one block) fails alone and is listed; the job completes with the others.
Closing the page loses nothing, and the job is listed under *Earlier jobs* with *Resume*. The criteria are worked out **once** when the job is made and kept as a list of locations, so a part never changes who qualifies
(a state-level criterion cannot be judged on one district's share). Measured: 156 Bihar villages with at least 50 water bodies and 50 acres, 11,098 water bodies,
23 parts, **548 clusters in 5 s**.

Cluster Planning's own *Plan the whole state* flow (parts requested one by one by the page) refuses criteria judged per state or per district, because a part would judge them on
its own share of the state or district; it says to use the Dashboard, or to judge the criteria per block, gram panchayat or village.

## Several databases (production)

Production serves the states from three databases behind one site (`docs/DEPLOYMENT.md`). The new endpoints are registered with that routing:
`/analytics/locations` is asked of every database and joined (rows ordered as each orders its own, totals added; a combined list can show the first
2,000 locations, choose a state for more), tiles are merged like the other tiles, and jobs go to the database of the chosen state (a job over states of
two databases is refused like cluster planning is). `POST /analytics/refresh` rebuilds the summary of the database that answers it (the main site's);
another database's summary is rebuilt by opening the Dashboard on that site, or counts live until then.

## Operating it

* **Deploy order** (as for every migration): `python backend/migrate.py` against each database first (`cloud.bat --env .env.<site> migrate` for the Neon ones),
  then deploy. The first run of migration 021 builds the summary (about 30 s for 1,000,000 water bodies, proportionally less per database). Nothing existing changes:
  new tables, indexes, triggers, and one optional field of the cluster rules.
* After importing or loading a state the Dashboard counts live until the summary is rebuilt (automatically, on the next visit; or *Admin → GIS settings → Rebuild summary now*).
* `cloud.bat … ids-from` also numbers `analytics_job` for a database that serves other states.
* Tests: `python -m pytest backend/tests/test_criteria.py` (no database), `test_analytics.py` (with `TEST_DATABASE_URL`: the numbers by construction, summary = live,
  every criterion, geography, stale summary, tiles, jobs end to end), `npm test --prefix frontend` (criteria text, units, CSV).

## Decisions worth knowing

* *No new infrastructure:* no Redis, queue, worker or second database. The summary table, the per-version caches and the job table do what was needed;
  a materialized view was not used because rebuilding must be guarded (lock, freshness, fallback), which a table and a function make explicit.
* *Gram panchayat* is supported end to end (tested on a synthetic layer: counts, summary = live, tiles, village rows, cluster jobs) and honest
  about having no data (above), rather than inventing boundaries.
* *Reports:* the Dashboard exports what it shows as CSV (all matching locations, joined from pages of 2,000) and a job's plan as CSV, GeoJSON and Excel.
  There is no separate Reports page.
