# Working with many states on a free database

There are three ways to use a state's data, from lightest to fullest:

| | Quick view | State pack (loaded on demand) | Always loaded |
|---|---|---|---|
| Where the data lives | the user's browser | object storage, copied into the database while in use | the database |
| Database space | none | while loaded (Bihar ≈ 300 MB) | always |
| Map, counts, area filters, export | yes | yes | yes |
| District / block / village counts, cross-boundary splits | no | yes | yes |
| Road / river / canal distances | no | yes | yes |
| Surveys, assignments, interventions, cluster plans | no | yes | yes |

Roads, rivers, canals, streams, railways and wetlands are drawn for **all of India** from
OpenStreetMap vector tiles in every mode, with no upload.

## Quick view (menu → Quick view)

Pick one or more KML / KMZ / GeoJSON / zipped Shapefile / CSV / Excel files and click
**Show on map**. A background worker reads the files in the browser. It keeps the full outlines
(simplified to about 1 m) and sends the map one clustered point per water body; outlines are
sent only for the visible area once zoomed in. Filters (area, type, ID or name), statistics,
the largest water bodies, per-feature attributes and CSV / GeoJSON export all work without the
server. Areas are spherical, within about 0.5 % of the app's equal-area values.
*Save to app…* opens Data Upload so the same file can be imported properly.

Reading speed: about 9,000 water bodies (25 MB of KML) in 3 s. A 500 MB KML takes a few
minutes and needs a few GB of free memory. KMZ is the same content, zipped.

## State packs (Admin → State data)

A state is its outline (admin unit of level `state`) plus every dataset tagged with it: water
bodies, boundaries below state level, and river / canal / dam layers. New state boundaries
register themselves; datasets are tagged after each import (`jj_tag_states()`).

* **Build pack.** Exports the state's rows into compressed CSV parts with a manifest, stored in
  `PACK_STORAGE`: `local` (folder `data/packs`) or `supabase` (Supabase Storage, bucket
  `state-packs`). Bihar: 262k rows, 21 parts, 62 MB (94 MB before compact packs), about a
  minute. Rebuild after importing or changing a state's data. The old pack is replaced once the
  new one is complete.
* **Load** (any user, from the State selector or here). This copies the parts back one per
  request (Maharashtra: 43 steps, about a minute, slowest step 8 s on this computer), then
  rebuilds the indexes. If the database would exceed `db_budget_mb` (430), the least recently
  used state (not used in the last 10 minutes) is unloaded first. If only a state used in the
  last 10 minutes could make room, the API answers 409 and an admin or analyst is asked whether
  to unload it anyway (`load?force=true`); field workers are told to ask one of them.
* **Unload** (admin, or automatic). This deletes the state's rows. It keeps every water body
  with a survey, intervention, field assignment, cluster-plan membership or a changed status,
  plus the boundaries they point to. They are hidden while the state is unloaded and
  reconnect when it is loaded again. The state outline always stays, so the state can still
  be selected.
* Road and stream networks (`pack_exclude_categories`) are never packed or unloaded; they are
  drawn from OSM tiles and their distances are precomputed.

Online settings (Vercel environment variables): `PACK_STORAGE=supabase`, `SUPABASE_URL`
(`https://<project>.supabase.co`) and `SUPABASE_SERVICE_KEY` (Project Settings → API →
`service_role` secret). The key stays on the server and is never sent to browsers.

API: `GET /state-packs`, `POST /state-packs/{id}/load | unload | build | touch`. Each POST does
one step and returns `{done, message, pct}`; call it again until `done`.

## Adding a state (prepared on this computer, sent online)

A new state is prepared in the local database, which has no size limit and holds the full road
network, and only its pack goes online:

```bash
python tools/add_state.py --state Maharashtra \
    --villages data/raw/boundaries/mh/mh1.geojson data/raw/boundaries/mh/mh2.geojson \
    --village-codes data/raw/boundaries/mh/mh.csv \
    --waterbodies C:/Users/me/Downloads/wb_mh_geojson.zip \
    --osm data/raw/osm/western-zone-latest.osm.pbf
cloud.bat state-push Maharashtra      # pack -> Supabase Storage; the state is listed online, unloaded
cloud.bat state-load Maharashtra      # or pick it in the app's State selector
```

`add_state.py` runs these steps (each one skipped when already done, `--steps` picks some):

1. **ids**: the state's rows get their own block of ids (10,000,000 per state), so its pack never
   collides with rows created online or with another state's pack.
2. **boundaries**: state → district → block (taluka / tehsil) → village from one village file;
   districts, blocks and the state outline are the villages merged. Every water body gets its
   village name and Census code.
3. **osm**: motorable roads and rivers, canals, streams and dams within 10 km of the state, from a
   Geofabrik extract (`india/<zone>-latest.osm.pbf`).
4. **waterbodies**: the NWIC / SAC file in any format and CRS, placed in its village, block and
   district with road / river / canal distances, all on the full outlines.
5. **lighten**: village outlines simplified as one coverage (shared borders stay shared), block,
   district and state outlines more; after step 4, so assignment used the full outlines.
6. **pack**: built in compact form (below), in `data/packs/<state id>/`.

`state-push` changes nothing online until every check has passed: the online app has this
version's tables, no id of the pack is taken online, the state is new there or unloaded, and
the files fit in storage. It then uploads the parts, checks each file's size online and lists the
state (outline + pack) in one transaction. For a state that goes into another database, add
`--env .env.<db>` to `state-push` and `state-load`: the state is listed and loaded there, and its
pack goes to the main site's storage (DEPLOYMENT.md, *One site, several databases*).

Sources:

* Water bodies: [National Water Data Portal](https://nwdp.nwic.gov.in/dataset/surface-waterbodies),
  *Surface Waterbodies* (SAC), per state (Andhra Pradesh: `wb_ap_geojson.zip`, West Bengal:
  `wb_wb_geojson.zip`). Use the GeoJSON or KML: the Madhya Pradesh Shapefile on the portal is a
  1.3 KB file with 4 features.
* Villages: [DataMeet Indian Village Boundaries](https://github.com/datameet/indian_village_boundaries)
  (ODbL; Bihar, Goa, Gujarat, Karnataka, Kerala, Maharashtra, Odisha, Rajasthan, Sikkim), or the
  portal's [Village Boundary](https://nwdp.nwic.gov.in/dataset/village-boundary) (Survey of India,
  every state). The portal gives them as zipped Shapefiles (`vb_soi_ap_shp.zip`,
  `vb_soi_wb_shp.zip`), which `add_state.py` reads as they are; a village with no code in the file
  gets no code. On the portal, the Shapefile listed as Telangana's is Uttarakhand's
  (`vb_soi_uk_shp.zip`); Telangana is `vb_soi_ts`. The Andhra Pradesh file still has the state's 13
  districts from before the 2022 reorganisation into 26, so the app shows 13 districts there.
* Roads and water lines: [Geofabrik India extracts](https://download.geofabrik.de/asia/india.html)
  (© OpenStreetMap contributors, ODbL); Andhra Pradesh from `southern-zone`, West Bengal from
  `eastern-zone`.

## Compact packs (several states on 500 MB)

A pack written by this version (format 2) takes much less space once loaded:

* **Original attributes, split losslessly.** Attributes that repeat across water bodies (type
  levels, turbidity, vegetation) go into a shared profile, attributes equal to the row's own
  columns (ID, type, area, lat / long) are rebuilt from them, and only the rest stays with the
  row. Every row is rebuilt and compared when the pack is built; a row that would not come back
  character for character keeps the full form. See DATA_MODEL.md.
* **Dataset values stored once.** Source, agency, date and CRS stay empty on the row when they
  equal the dataset's.
* **Outlines.** Water bodies within `pack_simplify_m` (1 m), river / canal / dam lines within
  `pack_simplify_layer_m` (5 m); their metric copy is rebuilt on load instead of shipped. Areas,
  splits, admin assignment and distances were computed on the full outlines and stay as they are.
* **Indexes rebuilt after loading** (filled row by row they come out a quarter larger).

Measured on a copy of the online database (outlines within 2 m, villages lightened):

| State | Water bodies | Villages | In the database when loaded | Pack |
|---|---:|---:|---:|---:|
| Bihar | 1,52,363 | 46,212 | 197 MB (305 MB before) | 62 MB (94 MB before) |
| Maharashtra | 1,81,708 | 48,926 | 272 MB | 108 MB |
| Telangana | 48,192 | 10,718 | 77 MB | 33 MB |
| Andhra Pradesh | 76,015 | 18,100 | 122 MB | 49 MB |
| West Bengal | 3,95,976 | 41,188 | 419 MB | 136 MB |
| Madhya Pradesh (offline, this computer only) | 1,42,110 | 55,937 | 240 MB | 98 MB |

Andhra Pradesh, West Bengal and Madhya Pradesh were measured after loading on Neon (`add_state.py`
had estimated 117, 416 and 233 MB).

Online, the states are kept in three free databases behind one site (DEPLOYMENT.md, *One site,
several databases*), each with its states loaded all the time:

* Supabase, Tokyo (500 MB, `db_budget_mb` 430): Bihar and Telangana, 274 MB.
* Neon, Ohio (1 GB, `db_budget_mb` 900): Maharashtra, 272 MB.
* Neon, Singapore (1 GB, `db_budget_mb` 900): Andhra Pradesh and West Bengal, 541 MB; the
  database is 533 MB with the app's own tables. West Bengal has 70 water bodies outside every
  mapped district (outside the Survey of India village map), Andhra Pradesh 1.

Madhya Pradesh was taken offline on 2026-10-07 to make room (no field work had been done there).
Its data and pack stay on this computer, and `cloud.bat --env .env.<db> state-push "Madhya Pradesh"`
followed by `state-load` brings it back into a database with about 240 MB to spare.

The packs of the five online states take about 390 MB of the main site's 1 GB Supabase Storage
(Madhya Pradesh's 98 MB pack was removed; Andhra Pradesh's 49 MB and West Bengal's 136 MB were
added). Supabase Pro (8 GB) holds every state loaded at once; all of India is estimated at 3.5–4 GB
(about 16 lakh water bodies, 6.4 lakh villages, rivers and canals).

Survey of India village files mark large reservoirs, submerged areas and reserved forests as units
of their own (code 999999); `add_state.py` names them "… (no village)".

Space is counted the way Supabase counts it, by the size of the database files. Unloading frees
rows inside the files without shrinking them, so loading treats that space as reusable (after a
vacuum, which unloading and loading now run), and a load that would still pass `db_budget_mb`
first unloads the least recently used state.

## Storage size

Every upload is compacted (see DEPLOYMENT.md, *Staying on the free plan*): outlines are
simplified within 0.5 m, and attributes with one value across the dataset are stored once.
Supabase Storage (free, 1 GB) holds about 10 packs the size of Bihar's. Keep the original
KML/KMZ files in a shared drive (Google Drive, for example); the app doesn't need them once a
pack is built.
