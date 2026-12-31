-- =====================================================================
-- State packs: load a state's data on demand, unload the least recently
-- used state when the database budget (free plan) is reached.
--
-- A state = its admin_unit (level 'state') + every dataset tagged with it
-- (water bodies, boundaries below state level, reference layers).
-- The pack (compressed CSV parts + manifest) lives in object storage; the
-- state outline itself always stays in the database, so every state can be
-- selected. See backend/app/services/packs.py.
-- =====================================================================
ALTER TABLE dataset ADD COLUMN IF NOT EXISTS state_unit_id integer REFERENCES admin_unit(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS dataset_state_idx ON dataset (state_unit_id);

CREATE TABLE IF NOT EXISTS state_pack (
    state_unit_id  integer PRIMARY KEY REFERENCES admin_unit(id) ON DELETE CASCADE,
    name           text NOT NULL,
    status         text NOT NULL DEFAULT 'loaded'
                   CHECK (status IN ('loaded', 'unloaded', 'loading', 'unloading')),
    manifest       jsonb,                 -- parts of the last built pack
    pack_built_at  timestamptz,
    pack_bytes     bigint,
    est_db_mb      double precision,      -- space the state takes when loaded
    loaded_at      timestamptz,
    last_used      timestamptz NOT NULL DEFAULT now(),
    progress       jsonb NOT NULL DEFAULT '{}',
    error          text
);

INSERT INTO app_setting (key, value, description) VALUES
 ('db_budget_mb', '430',
  'State packs: when loading a state would take the database above this size, the least recently used '
  'state is unloaded first (Supabase free plan: 500 MB).'),
 ('pack_exclude_categories', 'road,stream',
  'Layer categories not put into state packs (drawn from OpenStreetMap tiles; distances are precomputed). '
  'Their datasets are never unloaded.')
ON CONFLICT (key) DO NOTHING;

-- existing data: tag datasets with their state and register the states as loaded
UPDATE dataset d SET state_unit_id = s.sid FROM (
    SELECT u.dataset_id, coalesce(min(u.state_id), min(u.id) FILTER (WHERE u.level = 'state')) AS sid
    FROM admin_unit u GROUP BY u.dataset_id) s
WHERE d.id = s.dataset_id AND d.category = 'admin' AND d.state_unit_id IS NULL;

UPDATE dataset d SET state_unit_id = s.sid FROM (
    SELECT dataset_id, mode() WITHIN GROUP (ORDER BY calc_state_id) AS sid
    FROM waterbody WHERE calc_state_id IS NOT NULL GROUP BY dataset_id) s
WHERE d.id = s.dataset_id AND d.state_unit_id IS NULL;

UPDATE dataset d SET state_unit_id = (
    SELECT u.id FROM admin_unit u
    WHERE u.level = 'state' AND ST_Intersects(u.geom, (SELECT ST_SetSRID(ST_PointOnSurface(ST_Extent(lf.geom)::geometry), 4326)
                                                        FROM layer_feature lf WHERE lf.dataset_id = d.id))
    LIMIT 1)
WHERE d.state_unit_id IS NULL AND d.category NOT IN ('admin', 'waterbody');

INSERT INTO state_pack (state_unit_id, name, status, loaded_at)
SELECT id, name, 'loaded', now() FROM admin_unit WHERE level = 'state'
ON CONFLICT (state_unit_id) DO NOTHING;
