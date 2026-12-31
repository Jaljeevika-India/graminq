-- =====================================================================
-- Cluster planning: group nearby (candidate) water bodies into work
-- clusters that one team can survey / treat together.
--
--   cluster_plan         one saved planning run (filters + grouping rules)
--   plan_cluster         the clusters of a plan (derived: stats + hull)
--   plan_cluster_member  which water bodies belong to which cluster,
--                        with a suggested visit order
--
-- Clusters are DERIVED planning objects: they never change source data.
-- =====================================================================

CREATE TABLE IF NOT EXISTS cluster_plan (
    id           serial PRIMARY KEY,
    name         text NOT NULL,
    filters      jsonb NOT NULL DEFAULT '{}',      -- the water-body filter (URL keys) used
    params       jsonb NOT NULL DEFAULT '{}',      -- radius_m, min_size, max_size, max_span_m, within
    status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'archived')),
    note         text,
    input_count  integer NOT NULL DEFAULT 0,       -- water bodies matching the filter
    created_by   integer REFERENCES app_user(id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS plan_cluster (
    id                serial PRIMARY KEY,
    plan_id           integer NOT NULL REFERENCES cluster_plan(id) ON DELETE CASCADE,
    seq               integer NOT NULL,
    name              text NOT NULL,
    status            text NOT NULL DEFAULT 'proposed'
                      CHECK (status IN ('proposed', 'approved', 'assigned', 'in_progress', 'completed', 'dropped')),
    assigned_user_id  integer REFERENCES app_user(id) ON DELETE SET NULL,
    due_date          date,
    note              text,
    wb_count          integer NOT NULL,
    total_area_ha     double precision,
    span_m            double precision,                -- largest distance between two members
    route_m           double precision,                -- length of the suggested visit order
    avg_road_dist_m   double precision,
    villages          integer,
    district_id       integer REFERENCES admin_unit(id) ON DELETE SET NULL,
    block_id          integer REFERENCES admin_unit(id) ON DELETE SET NULL,
    centroid          geometry(Point, 4326) NOT NULL,
    hull              geometry(Geometry, 4326),
    UNIQUE (plan_id, seq)
);
CREATE INDEX IF NOT EXISTS plan_cluster_plan_idx ON plan_cluster (plan_id);

CREATE TABLE IF NOT EXISTS plan_cluster_member (
    cluster_id    integer NOT NULL REFERENCES plan_cluster(id) ON DELETE CASCADE,
    waterbody_id  bigint  NOT NULL REFERENCES waterbody(id) ON DELETE CASCADE,
    visit_order   integer NOT NULL,
    PRIMARY KEY (cluster_id, waterbody_id)
);
CREATE INDEX IF NOT EXISTS plan_cluster_member_wb_idx ON plan_cluster_member (waterbody_id);
