# Cluster planning

**Cluster Planning** (menu → *Cluster Planning*, for Admin and GIS Analyst) groups nearby water
bodies into **work clusters**: sets of ponds that one team can survey or treat on one trip.
You can save a set of clusters as a **plan**, track each cluster's status, and assign a whole
cluster to a field worker, who then gets its ponds in visit order.

Clusters are derived planning objects. They never change the source data.

## Workflow

1. **Choose the water bodies.** Pick an area (district or block) and criteria: minimum area,
   maximum road distance, not yet surveyed. Every other map filter also applies (type, near a
   river or canal, drawn polygon…). From the **Candidate finder**, the *Plan clusters* button
   carries the current candidate filters over.
2. **Set the grouping rules** (see below) and click **Preview clusters**. The preview draws the
   cluster outlines on the map and lists every cluster. Water bodies **not in any cluster** are
   never hidden: they are ringed on the map (red: too few neighbours; orange: cut off by the size
   or width limit) and listed largest first, with a CSV download.
   **Compare settings** runs the three ready-made rules (and yours) on the same water bodies and
   shows clusters, water bodies included, left out, average size and average route side by side;
   *Use this* applies one.
3. **Save as plan.** The plan stores the filters, the rules and a snapshot of the clusters.
   Plans are listed under *Saved cluster plans*.
4. **Work the plan.** Open a plan, click a cluster (in the table or on the map) and:
   * set its **status**: Proposed → Approved → Assigned → In progress → Completed, or Dropped;
   * **assign** it to a field worker with a due date. Every pond in the cluster is assigned in
     visit order, and the field worker's *My work* shows "Cluster … · stop N";
   * open the whole **visit order** in Google Maps, in parts of 10 stops (5 on a phone, where Maps
     takes fewer waypoints), each part starting where the last one ended; or download it as
     **GPX** / **KML** for phone map apps that work offline (Organic Maps, OsmAnd, Google Earth);
   * add a note (partner, season, budget…).
5. **Track progress.** An assigned cluster moves to *In progress* by itself at its first survey
   and to *Completed* when every one of its ponds is surveyed (a survey that needs verification
   counts as started, not done). It never moves back by itself; proposed, approved and dropped
   clusters are left to the planner. The **Progress** table shows, by field worker or by block,
   clusters done, ponds surveyed, the next due date and overdue clusters. Field workers see each
   cluster's remaining stops under *My work → Routes* (Google Maps parts and GPX).
6. **Export.** *CSV*: one row per water body, with cluster, visit order, location and status.
   *GeoJSON*: the cluster outlines with their statistics, for QGIS or Google Earth.
   *GPX*: every cluster's stops and route, for phone map apps.

## Plan file (one file with every layer)

On a saved plan, **Plan file** downloads `<plan>_<date>.jjplan.geojson`. This single file contains:

* **Clusters**: outline, status, assigned worker, due date, note and statistics;
* **Water bodies**: each member's real outline, with visit order, area, road / river / canal
  distances, village, block, district and survey status;
* **Context layers** inside the plan area plus about 1 km: rivers, canals, streams, dams, roads
  and any other layer loaded in the database.

Uses:

* **Look at it later, as it was.** In Cluster Planning, click **Open plan file…**. The file is
  shown in the browser exactly as it was exported, with each layer switchable, and nothing is
  uploaded. The nationwide OSM base layers are drawn underneath.
* **Import into app as a plan.** This recreates the plan, with statuses, due dates and notes. Water
  bodies are matched by application ID + source ID, then by source ID + dataset name, and ponds
  that aren't found are reported. Field-worker assignments are not carried over, because users
  differ between installations.
* **QGIS / Google Earth.** It is plain GeoJSON. Filter or style on `layer`.

Only the clusters and the water-body keys are sent to the server on import. The request stays
small, well under Vercel's 4.5 MB limit, even when the file itself is several MB.

## Grouping rules

| Rule | Default | Meaning |
|---|---|---|
| Neighbours within (m) | 1000 | Two water bodies are neighbours when their representative points are at most this far apart. A cluster is a chain of neighbours. |
| Minimum per cluster | 3 | Fewer neighbours than this means *not in any cluster*. No cluster is ever smaller. |
| Largest cluster | 25 | Large chains are cut into compact parts. No cluster is ever larger. |
| Max cluster width (km) | none | Also cuts clusters wider than this. No cluster is ever wider. |
| Keep each cluster inside one | Block | Clusters never cross this boundary, so each cluster belongs to one block team. Choose *No boundary rule* to allow crossing. |
| Minimum combined area (acres, API `min_area_ha`) | none | A cluster whose water bodies add up to less than this is not made; they are listed as *not clustered, reason: area*. Offered by the Dashboard's cluster generation (and by the API here). |
| Add left-overs to a nearby cluster (km) | off | A water body not in any cluster joins the nearest cluster in the same boundary with a member within this distance, while that cluster stays within the largest size and width. Use more than the neighbour distance (switching it on sets twice that). |

Method, on metric coordinates (the UTM zone of the planned area: 45N for Bihar, 43N or 44N for
Maharashtra; one fixed zone for every state would make distances in a far state a few percent long):

1. **Grouping** in PostGIS: `ST_ClusterDBSCAN(eps = radius, minpoints = minimum)`, partitioned
   by the chosen admin unit.
2. **Limits** in `backend/app/services/cluster_engine.py` (the same code, step for step, as the
   browser planner `frontend/src/workers/clusterEngine.ts`): a group over the largest size or
   wider than the width is cut in two, again and again. The cut is the natural one (2-means from
   the two points farthest apart) when it needs no extra clusters and leaves both sides at least
   the minimum; otherwise a size cut goes across the group's long axis, in shares of the number
   of clusters it needs. A part still under the minimum (a width cut can isolate an outlier)
   joins the nearest part of its group if the result keeps both limits; otherwise its ponds are
   listed as *cut off by the limits*. A largest size of at least *2 x minimum - 1* guarantees
   that size cuts never leave a part too small; the rules panel warns below that.
3. **Left-overs** (optional): attached as described above; distances are to the cluster's own
   members, so attached ponds do not pull in more ponds.

The **visit order** starts at the member closest to a road and always moves to the nearest
unvisited pond; a 2-opt pass then reverses any stretch of the route that makes it shorter (8 %
shorter in total on Madhubani). *Visit route* is the length of that route and *Width* is the
largest distance between two members. Both are straight-line distances, not road distances.

Cluster names are *Block C01, C02…*, numbered by total area within each block.

## Limits and tips

* One run handles up to **30,000 water bodies**; a larger selection (a whole state, all states) is
  planned **district by district** automatically (`GET /cluster-plans/parts`; a district above the limit
  is planned block by block). Clusters stay inside a block (or panchayat, or district), so the parts give
  exactly the clusters of one run; with *No boundary rule* clusters this large stop at district borders.
  The plan is saved as one plan per state: made from its first part, the others added with
  `POST /cluster-plans/{id}/parts` (a part sent twice is added once, so *Save* can be pressed again after
  an interruption). Water bodies outside every mapped district are not planned and are counted on the page.
  Checked on the four states' real data: Maharashtra (1,81,715 ponds, 37 parts) previews in about 8 s and
  saves in about 20 s on a laptop; one run of a district equals its blocks planned one by one.
* *At most … water bodies* left empty means **no limit** (sent as `max_size=none`; a link without
  `max_size` keeps the default 25).
* A plan is a **snapshot**. If new data is imported, or the ponds' survey status changes the
  filter result, make a new plan (*re-plan with the same filters*). Progress counts
  (surveyed / total) are always live.
* Deleting a plan keeps the field assignments that were already made.
* Not sure which distance to use? Preview once, then **Compare settings**.
* Typical settings:
  * Survey planning: 1 km, min 3, at most 20–25, within block, left-overs within 2 km.
  * Intervention packages for one contractor: 2–3 km, min 5, max width 5 km.

## Generating clusters from the Dashboard

The Dashboard's **Cluster generation** ([ANALYTICS.md](ANALYTICS.md#cluster-generation)) makes a plan from the water bodies of the locations that meet
a count / area criterion. It runs as a job in parts with progress (so it handles a whole state), uses these same rules and engine, and saves an ordinary draft plan
that opens here.

## API

See [API.md](API.md#cluster-planning).
