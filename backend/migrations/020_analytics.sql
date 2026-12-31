-- =====================================================================
-- 020 — analytics: water bodies counted and added up per location
--
-- The Dashboard asks "which villages / blocks / districts hold at least N water bodies, or at least A acres of
-- them". Answering that live means reading every water body of the selection, so the answer is kept:
--
--   admin_wb_summary  one row per admin unit that holds water bodies: how many (counted once, in the unit that
--                     contains a pond's representative point) and how much area (a pond on a boundary shares its
--                     area between the units, exactly as /water-bodies/breakdown does). Rebuilt by
--                     jj_refresh_admin_summary() (020_functions_analytics.sql) after every import / state load.
--   summary_change    one row per transaction that changes anything the summary is made of (a statement trigger,
--                     like data_change). The summary remembers the sum it was built at; while the two differ the
--                     API ignores the summary and counts live, so a stale summary is never shown as current.
--                     Survey and status updates do not touch it (they are not in the column lists below).
--   analytics_eligible  answers of the live count worked out once per data version (a cache: unlogged)
--   analytics_job     cluster generation jobs (progress is kept, so a job survives a closed page)
--
-- Everything is new tables / indexes / triggers: nothing existing changes.
-- =====================================================================

CREATE TABLE IF NOT EXISTS admin_wb_summary (
    unit_id       integer PRIMARY KEY REFERENCES admin_unit(id) ON DELETE CASCADE,
    level         text NOT NULL,
    wb_count      integer NOT NULL,
    area_ha       double precision NOT NULL,
    villages      integer,                -- state / district / block: villages of it that hold water bodies
    blocks        integer,                -- state / district: blocks of it that hold water bodies
    panchayat_id  integer                 -- village: the panchayat most of its water bodies lie in (when loaded)
);
CREATE INDEX IF NOT EXISTS admin_wb_summary_count_idx ON admin_wb_summary (level, wb_count);
CREATE INDEX IF NOT EXISTS admin_wb_summary_area_idx  ON admin_wb_summary (level, area_ha);

CREATE TABLE IF NOT EXISTS summary_change (
    txid bigint PRIMARY KEY DEFAULT txid_current(),
    n    bigint NOT NULL DEFAULT 1
);

CREATE OR REPLACE FUNCTION jj_summary_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO summary_change (txid) VALUES (txid_current()) ON CONFLICT (txid) DO NOTHING;
    RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS jj_summary_changed_ins ON waterbody;
CREATE TRIGGER jj_summary_changed_ins AFTER INSERT OR DELETE OR TRUNCATE ON waterbody
    FOR EACH STATEMENT EXECUTE FUNCTION jj_summary_changed();
-- only the columns the summary reads: a survey / status update (the common write) does not count as a change
DROP TRIGGER IF EXISTS jj_summary_changed_upd ON waterbody;
CREATE TRIGGER jj_summary_changed_upd AFTER UPDATE OF dataset_id, calc_area_ha, source_area_ha, calc_state_id,
        calc_district_id, calc_block_id, calc_panchayat_id, calc_village_id, cross_district, cross_block,
        cross_village, cross_panchayat ON waterbody
    FOR EACH STATEMENT EXECUTE FUNCTION jj_summary_changed();

DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['waterbody_admin_split', 'admin_unit', 'dataset'] LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS jj_summary_changed ON %I', t);
        EXECUTE format('CREATE TRIGGER jj_summary_changed AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON %I '
                       'FOR EACH STATEMENT EXECUTE FUNCTION jj_summary_changed()', t);
    END LOOP;
END $$;

-- the unit lists of one aggregation level are asked for by state / district / block
CREATE INDEX IF NOT EXISTS admin_unit_level_state_idx ON admin_unit (level, state_id);

CREATE UNLOGGED TABLE IF NOT EXISTS analytics_eligible (
    key        text PRIMARY KEY,             -- hash of the selection and the criteria
    version    bigint NOT NULL,              -- jj_data_version() when it was worked out
    level      text NOT NULL,
    unit_ids   integer[] NOT NULL,
    counts     integer[] NOT NULL,
    areas      double precision[] NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS analytics_job (
    id            serial PRIMARY KEY,
    kind          text NOT NULL DEFAULT 'cluster',
    name          text NOT NULL,
    status        text NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
    filters       jsonb NOT NULL DEFAULT '{}',   -- the selection (URL keys) without the location criteria
    criteria      jsonb NOT NULL DEFAULT '{}',   -- the location criteria in words / as sent, for display
    unit_level    text,                          -- the criteria, worked out once: the eligible units ...
    unit_ids      integer[],                     -- ... (every part uses this exact list)
    params        jsonb NOT NULL DEFAULT '{}',   -- grouping rules (radius_m, min_size, ...)
    parts         jsonb NOT NULL DEFAULT '[]',   -- [{state_id, district_id, block_id, count, status, clusters, error}]
    parts_total   integer NOT NULL DEFAULT 0,
    parts_done    integer NOT NULL DEFAULT 0,
    input_count   integer NOT NULL DEFAULT 0,    -- water bodies in the selection
    cluster_count integer NOT NULL DEFAULT 0,
    clustered     integer NOT NULL DEFAULT 0,
    unclustered   integer NOT NULL DEFAULT 0,
    area_ha       double precision NOT NULL DEFAULT 0,
    plan_id       integer REFERENCES cluster_plan(id) ON DELETE SET NULL,
    error         text,
    created_by    integer REFERENCES app_user(id) ON DELETE SET NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    started_at    timestamptz,
    finished_at   timestamptz,
    updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS analytics_job_created_idx ON analytics_job (created_at DESC);
