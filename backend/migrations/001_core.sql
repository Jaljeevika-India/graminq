-- =====================================================================
-- 001_core.sql  —  Jaljeevika Water Body GIS: core schema
--
-- Conventions
--   * All stored geometries are EPSG:4326 unless the column name ends in
--     _m (metric CRS from app_setting.distance_srid) or _3857 (web mercator,
--     used only for tile generation).
--   * SOURCE columns (source_*, original_attributes, geom) are written once
--     at import time and never overwritten by calculations.
--   * DERIVED columns are prefixed calc_ (or are clearly derived: rep_point,
--     road_dist_m, cross_*). They can be recomputed at any time with
--     jj_derive_waterbodies().
--   * Jaljeevika programme columns (survey_status, intervention_status)
--     are neither source nor derived; they are updated by field surveys.
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ---------------------------------------------------------------------
-- Settings (CRS choices are data, not code, so they can be audited)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app_setting (
    key         text PRIMARY KEY,
    value       text NOT NULL,
    description text
);

INSERT INTO app_setting (key, value, description) VALUES
 ('area_srid', '6933',
  'Equal-area CRS for all area calculations. EPSG:6933 (WGS 84 / NSIDC EASE-Grid 2.0) has <0.02% area error over Bihar. '
  'EPSG:7755 (India NSF LCC) is conformal and under-reports area by ~3.8% in Bihar, so it is not used for area.'),
 ('distance_srid', '32645',
  'Metric CRS for distance calculations. EPSG:32645 (UTM 45N) has ~0.1% scale error over Bihar.'),
 ('split_min_area_ha', '0.0001',
  'Pieces of a waterbody smaller than this (1 m²) are ignored when splitting across admin boundaries (boundary noise).'),
 ('admin_nearest_max_m', '2000',
  'If a waterbody representative point falls in a boundary gap, assign to the nearest unit within this distance.')
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION jj_setting(p_key text) RETURNS text
LANGUAGE sql STABLE AS $$ SELECT value FROM app_setting WHERE key = p_key $$;

-- ---------------------------------------------------------------------
-- Users & roles
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app_user (
    id             serial PRIMARY KEY,
    email          text NOT NULL UNIQUE,
    full_name      text NOT NULL DEFAULT '',
    password_hash  text NOT NULL,
    role           text NOT NULL CHECK (role IN ('admin', 'analyst', 'field')),
    is_active      boolean NOT NULL DEFAULT true,
    created_at     timestamptz NOT NULL DEFAULT now(),
    last_login_at  timestamptz
);

-- ---------------------------------------------------------------------
-- Datasets: every imported file is a dataset and stays a separate layer
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dataset (
    id               serial PRIMARY KEY,
    name             text NOT NULL,
    -- waterbody | admin | road | river | stream | canal | dam | wetland |
    -- railway | settlement | school | field_visit | other
    category         text NOT NULL,
    admin_level      text,                 -- for category = admin
    source           text,                 -- e.g. 'NWIC / SAC Hydrological Layer'
    source_agency    text,
    source_date      date,
    source_url       text,
    license          text,
    description      text,
    file_name        text,
    file_size_bytes  bigint,
    file_format      text,                 -- kml | kmz | geojson | shapefile | csv | xlsx
    original_crs     text,                 -- as detected in the file, e.g. 'EPSG:7755'
    geometry_types   text[],
    fields           jsonb NOT NULL DEFAULT '[]',   -- source attribute schema
    field_mapping    jsonb NOT NULL DEFAULT '{}',   -- {id_field, type_field, area_field, name_field}
    feature_count    integer NOT NULL DEFAULT 0,
    status           text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'importing', 'processing', 'processed', 'failed', 'deleted')),
    is_active        boolean NOT NULL DEFAULT true,
    style            jsonb NOT NULL DEFAULT '{}',
    metadata         jsonb NOT NULL DEFAULT '{}',
    created_by       integer REFERENCES app_user(id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    processed_at     timestamptz,
    deleted_at       timestamptz
);
CREATE INDEX IF NOT EXISTS dataset_category_idx ON dataset (category) WHERE status <> 'deleted';

CREATE TABLE IF NOT EXISTS import_job (
    id                   serial PRIMARY KEY,
    dataset_id           integer NOT NULL REFERENCES dataset(id) ON DELETE CASCADE,
    kind                 text NOT NULL DEFAULT 'import' CHECK (kind IN ('import', 'reprocess')),
    status               text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'complete', 'failed', 'cancelled')),
    client               text,             -- 'browser' | 'cli'
    features_detected    integer,
    features_received    integer NOT NULL DEFAULT 0,
    features_inserted    integer NOT NULL DEFAULT 0,
    valid_geometries     integer NOT NULL DEFAULT 0,
    repaired_geometries  integer NOT NULL DEFAULT 0,
    failed_geometries    integer NOT NULL DEFAULT 0,
    empty_geometries     integer NOT NULL DEFAULT 0,
    duplicate_ids        integer NOT NULL DEFAULT 0,
    reprojected_from     text,
    report               jsonb NOT NULL DEFAULT '{}',
    started_by           integer REFERENCES app_user(id) ON DELETE SET NULL,
    started_at           timestamptz NOT NULL DEFAULT now(),
    finished_at          timestamptz
);

CREATE TABLE IF NOT EXISTS import_log (
    id           bigserial PRIMARY KEY,
    job_id       integer REFERENCES import_job(id) ON DELETE CASCADE,
    dataset_id   integer NOT NULL REFERENCES dataset(id) ON DELETE CASCADE,
    level        text NOT NULL CHECK (level IN ('info', 'warning', 'error')),
    feature_ref  text,
    message      text NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS import_log_dataset_idx ON import_log (dataset_id, level);

-- ---------------------------------------------------------------------
-- Administrative units (state > district > block > panchayat/village)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS admin_unit (
    id                   serial PRIMARY KEY,
    dataset_id           integer REFERENCES dataset(id) ON DELETE CASCADE,
    level                text NOT NULL CHECK (level IN ('state', 'district', 'block', 'panchayat', 'village')),
    name                 text NOT NULL,
    code                 text,                         -- census / LGD code where available
    parent_id            integer REFERENCES admin_unit(id) ON DELETE SET NULL,
    -- ancestors (denormalised for fast filtering)
    state_id             integer,
    district_id          integer,
    block_id             integer,
    state_name           text,
    district_name        text,
    block_name           text,
    original_attributes  jsonb NOT NULL DEFAULT '{}',
    geom                 geometry(MultiPolygon, 4326) NOT NULL,
    label_point          geometry(Point, 4326),
    calc_area_ha         double precision,
    bbox                 double precision[]            -- [minx, miny, maxx, maxy]
);
CREATE INDEX IF NOT EXISTS admin_unit_geom_idx   ON admin_unit USING gist (geom);
CREATE INDEX IF NOT EXISTS admin_unit_level_idx  ON admin_unit (level, parent_id);
CREATE INDEX IF NOT EXISTS admin_unit_dist_idx   ON admin_unit (district_id);
CREATE INDEX IF NOT EXISTS admin_unit_block_idx  ON admin_unit (block_id);
CREATE INDEX IF NOT EXISTS admin_unit_name_trgm  ON admin_unit USING gin (name gin_trgm_ops);

-- ---------------------------------------------------------------------
-- Water bodies
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS waterbody (
    id                    bigserial PRIMARY KEY,         -- waterbody_id (application ID)
    dataset_id            integer NOT NULL REFERENCES dataset(id) ON DELETE CASCADE,

    -- SOURCE (never overwritten)
    source_id             text NOT NULL,                 -- original ID in source file
    source_name           text,
    source_type           text,                          -- waterbody_type as given by source
    source_area_ha        double precision,              -- area as supplied by source (if any)
    source_lat            double precision,
    source_lon            double precision,
    source                text,
    source_agency         text,
    source_date           date,
    original_crs          text,
    original_attributes   jsonb NOT NULL DEFAULT '{}',
    geom                  geometry(Geometry, 4326) NOT NULL,

    -- GEOMETRY QA (import log for this feature)
    geom_was_invalid      boolean NOT NULL DEFAULT false,
    geom_invalid_reason   text,
    geom_repair_method    text,                          -- make_valid | buffer0 | null
    source_id_duplicate   boolean NOT NULL DEFAULT false,

    -- DERIVED (recomputable)
    calc_area_ha          double precision,
    calc_perimeter_m      double precision,
    analysis_area_ha      double precision GENERATED ALWAYS AS (coalesce(calc_area_ha, source_area_ha)) STORED,
    rep_point             geometry(Point, 4326),
    rep_point_3857        geometry(Point, 3857),
    calc_state_id         integer REFERENCES admin_unit(id) ON DELETE SET NULL,
    calc_district_id      integer REFERENCES admin_unit(id) ON DELETE SET NULL,
    calc_block_id         integer REFERENCES admin_unit(id) ON DELETE SET NULL,
    calc_panchayat_id     integer REFERENCES admin_unit(id) ON DELETE SET NULL,
    calc_village_id       integer REFERENCES admin_unit(id) ON DELETE SET NULL,
    admin_assign_method   text,                          -- rep_point | nearest | none
    cross_district        boolean NOT NULL DEFAULT false,
    cross_block           boolean NOT NULL DEFAULT false,
    cross_village         boolean NOT NULL DEFAULT false,
    cross_panchayat       boolean NOT NULL DEFAULT false,
    cross_boundary_flag   boolean NOT NULL DEFAULT false,
    road_dist_m           double precision,
    nearest_road_id       bigint,
    derived_at            timestamptz,

    -- JALJEEVIKA PROGRAMME STATUS
    survey_status         text NOT NULL DEFAULT 'not_surveyed'
                          CHECK (survey_status IN ('not_surveyed', 'surveyed', 'needs_verification')),
    intervention_status   text NOT NULL DEFAULT 'none'
                          CHECK (intervention_status IN ('none', 'required', 'in_progress', 'completed')),
    last_survey_id        bigint,
    created_at            timestamptz NOT NULL DEFAULT now(),
    updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS waterbody_geom_idx      ON waterbody USING gist (geom);
CREATE INDEX IF NOT EXISTS waterbody_rep_idx       ON waterbody USING gist (rep_point);
CREATE INDEX IF NOT EXISTS waterbody_rep3857_idx   ON waterbody USING gist (rep_point_3857);
CREATE INDEX IF NOT EXISTS waterbody_dataset_idx   ON waterbody (dataset_id, source_id);
CREATE INDEX IF NOT EXISTS waterbody_district_idx  ON waterbody (calc_district_id);
CREATE INDEX IF NOT EXISTS waterbody_block_idx     ON waterbody (calc_block_id);
CREATE INDEX IF NOT EXISTS waterbody_village_idx   ON waterbody (calc_village_id);
CREATE INDEX IF NOT EXISTS waterbody_panchayat_idx ON waterbody (calc_panchayat_id);
CREATE INDEX IF NOT EXISTS waterbody_area_idx      ON waterbody (analysis_area_ha);
CREATE INDEX IF NOT EXISTS waterbody_road_idx      ON waterbody (road_dist_m);
CREATE INDEX IF NOT EXISTS waterbody_survey_idx    ON waterbody (survey_status, intervention_status);
CREATE INDEX IF NOT EXISTS waterbody_srcid_trgm    ON waterbody USING gin (source_id gin_trgm_ops);

-- Area allocation for waterbodies that cross an admin boundary.
-- Only crossing waterbodies have rows here (one row per intersecting unit).
CREATE TABLE IF NOT EXISTS waterbody_admin_split (
    waterbody_id   bigint  NOT NULL REFERENCES waterbody(id) ON DELETE CASCADE,
    admin_unit_id  integer NOT NULL REFERENCES admin_unit(id) ON DELETE CASCADE,
    level          text    NOT NULL,
    area_ha        double precision NOT NULL,
    PRIMARY KEY (waterbody_id, admin_unit_id)
);
CREATE INDEX IF NOT EXISTS wb_split_unit_idx ON waterbody_admin_split (admin_unit_id);

-- ---------------------------------------------------------------------
-- Reference layers (roads, rivers, canals, railways, settlements, ...)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS layer_feature (
    id                   bigserial PRIMARY KEY,
    dataset_id           integer NOT NULL REFERENCES dataset(id) ON DELETE CASCADE,
    category             text NOT NULL,              -- copy of dataset.category (for partial indexes)
    source_id            text,
    name                 text,
    feature_class        text,                       -- e.g. OSM highway=primary
    original_attributes  jsonb NOT NULL DEFAULT '{}',
    geom                 geometry(Geometry, 4326) NOT NULL,
    geom_m               geometry(Geometry)          -- in distance_srid, for metric proximity queries
);
CREATE INDEX IF NOT EXISTS layer_feature_geom_idx   ON layer_feature USING gist (geom);
CREATE INDEX IF NOT EXISTS layer_feature_geomm_idx  ON layer_feature USING gist (geom_m);
CREATE INDEX IF NOT EXISTS layer_feature_road_idx   ON layer_feature USING gist (geom_m) WHERE category = 'road';
CREATE INDEX IF NOT EXISTS layer_feature_ds_idx     ON layer_feature (dataset_id, category);

-- ---------------------------------------------------------------------
-- Field surveys (designed now, used by the survey screens)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS survey (
    id                         bigserial PRIMARY KEY,
    waterbody_id               bigint NOT NULL REFERENCES waterbody(id) ON DELETE CASCADE,
    surveyor_id                integer REFERENCES app_user(id) ON DELETE SET NULL,
    surveyor_name              text,
    survey_date                date NOT NULL DEFAULT current_date,
    gps                        geometry(Point, 4326),
    gps_accuracy_m             double precision,
    water_availability         text CHECK (water_availability IN ('perennial', 'seasonal', 'dry', 'unknown')),
    water_availability_months  smallint CHECK (water_availability_months BETWEEN 0 AND 12),
    condition                  text CHECK (condition IN ('good', 'fair', 'poor', 'degraded')),
    encroachment               text CHECK (encroachment IN ('none', 'partial', 'severe')),
    desilting_required         boolean,
    recharge_potential         text CHECK (recharge_potential IN ('low', 'medium', 'high')),
    irrigation_potential       text CHECK (irrigation_potential IN ('low', 'medium', 'high')),
    intervention_required      boolean,
    intervention_types         text[],
    remarks                    text,
    extra                      jsonb NOT NULL DEFAULT '{}',    -- programme-specific fields (fisheries, makhana, ...)
    status                     text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'verified', 'rejected')),
    created_at                 timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS survey_wb_idx  ON survey (waterbody_id, survey_date DESC);
CREATE INDEX IF NOT EXISTS survey_gps_idx ON survey USING gist (gps);

CREATE TABLE IF NOT EXISTS survey_photo (
    id            bigserial PRIMARY KEY,
    survey_id     bigint NOT NULL REFERENCES survey(id) ON DELETE CASCADE,
    file_name     text,
    content_type  text NOT NULL DEFAULT 'image/jpeg',
    size_bytes    integer,
    storage       text NOT NULL DEFAULT 'db' CHECK (storage IN ('db', 'url')),
    url           text,
    data          bytea,                      -- used when storage = 'db' (photos are resized in the browser)
    gps           geometry(Point, 4326),
    taken_at      timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS field_assignment (
    id            bigserial PRIMARY KEY,
    waterbody_id  bigint  NOT NULL REFERENCES waterbody(id) ON DELETE CASCADE,
    user_id       integer NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
    assigned_by   integer REFERENCES app_user(id) ON DELETE SET NULL,
    due_date      date,
    status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'cancelled')),
    note          text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (waterbody_id, user_id)
);
CREATE INDEX IF NOT EXISTS field_assignment_user_idx ON field_assignment (user_id, status);

CREATE TABLE IF NOT EXISTS intervention (
    id              bigserial PRIMARY KEY,
    waterbody_id    bigint NOT NULL REFERENCES waterbody(id) ON DELETE CASCADE,
    survey_id       bigint REFERENCES survey(id) ON DELETE SET NULL,
    kind            text NOT NULL,             -- desilting | inlet_repair | bund | recharge_pit | ...
    status          text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'in_progress', 'completed', 'cancelled')),
    start_date      date,
    end_date        date,
    description     text,
    estimated_cost  numeric,
    created_by      integer REFERENCES app_user(id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS intervention_wb_idx ON intervention (waterbody_id);

-- Saved candidate queries ("Find Candidate Water Bodies")
CREATE TABLE IF NOT EXISTS saved_query (
    id          serial PRIMARY KEY,
    name        text NOT NULL,
    filters     jsonb NOT NULL,
    created_by  integer REFERENCES app_user(id) ON DELETE SET NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
