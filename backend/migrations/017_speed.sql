-- =====================================================================
-- 017 — work the database does not have to repeat.
--
-- On the Supabase free plan the database machine is small (0.5 GB of memory, a disk that slows to a crawl once
-- its daily allowance of fast reads is used up). Counting a big state's water bodies takes seconds there, and a
-- dashboard asks for many answers at once, so requests queued until they timed out. Two changes:
--
-- 1. data_change + api_cache: every transaction that changes data behind the statistics adds one row to
--    data_change (a statement trigger; transactions never wait for each other's row). The data version is the
--    sum of `n`, which a reader sees in the same snapshot as the data itself. A statistic is worked out once and
--    kept in api_cache with the version it was worked out at; it is read back while that version is current.
-- 2. the map's cluster grid also records state, district and block, so the zoomed-out map of a chosen state /
--    district / block is read from the grid instead of counting every pond for every tile.
-- =====================================================================

CREATE TABLE IF NOT EXISTS data_change (
    txid bigint PRIMARY KEY DEFAULT txid_current(),   -- one row per changing transaction
    n    bigint NOT NULL DEFAULT 1,                   -- > 1 only for the row that sums up compacted rows
    at   timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION jj_data_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO data_change (txid) VALUES (txid_current()) ON CONFLICT (txid) DO NOTHING;
    RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION jj_data_version() RETURNS bigint LANGUAGE sql STABLE AS $$
    SELECT coalesce(sum(n), 0)::bigint FROM data_change
$$;

-- many rows into one with the same total (the version does not change); run now and then
CREATE OR REPLACE FUNCTION jj_compact_data_change() RETURNS void LANGUAGE sql AS $$
    WITH d AS (DELETE FROM data_change WHERE true RETURNING n)
    INSERT INTO data_change (n) SELECT sum(n) FROM d HAVING count(*) > 0
$$;

DO $$
DECLARE t text;
BEGIN
    -- every table a statistic or filter reads (app_setting: the distance projection). Not state_pack: opening
    -- a state notes when it was last used, which changes no number (loading one changes the tables below).
    FOREACH t IN ARRAY ARRAY['waterbody', 'waterbody_admin_split', 'admin_unit', 'dataset', 'field_assignment',
                             'layer_feature', 'plan_cluster', 'plan_cluster_member', 'app_setting'] LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS jj_data_changed ON %I', t);
        EXECUTE format('CREATE TRIGGER jj_data_changed AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON %I '
                       'FOR EACH STATEMENT EXECUTE FUNCTION jj_data_changed()', t);
    END LOOP;
END $$;

-- answers worked out once (a cache: unlogged, emptied if the server restarts)
CREATE UNLOGGED TABLE IF NOT EXISTS api_cache (
    key        text PRIMARY KEY,                 -- endpoint + hash of the request
    version    bigint NOT NULL,                  -- jj_data_version() when it was worked out
    body       text NOT NULL,                    -- the JSON answer
    created_at timestamptz NOT NULL DEFAULT now()
);

-- cluster grid per state / district / block (rows of a cell are added up when drawn without a filter)
ALTER TABLE waterbody_grid ADD COLUMN IF NOT EXISTS state_id integer,
                           ADD COLUMN IF NOT EXISTS district_id integer,
                           ADD COLUMN IF NOT EXISTS block_id integer;
ALTER TABLE waterbody_grid DROP CONSTRAINT IF EXISTS waterbody_grid_pkey;
CREATE INDEX IF NOT EXISTS waterbody_grid_cell_idx ON waterbody_grid (z, cx, cy);
SELECT jj_refresh_grid();
