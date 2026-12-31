-- =====================================================================
-- 013 — several states on a small database
--
-- * attr_profile: a water body's original attributes are stored in two parts. The part shared by
--   many water bodies of a dataset (low-variety attributes such as type, turbidity or vegetation,
--   plus rules that rebuild attributes equal to the water body's own columns, such as the source
--   ID, area or lat / long) is one row here; waterbody.original_attributes keeps only what is
--   unique to the water body. A profile is identified by a hash of its content, so packs built in
--   different databases agree on it. jj_wb_attributes() (014_functions_attributes.sql) rebuilds
--   the original attributes exactly. Packs are written in this form (backend/app/services/packs.py),
--   every row checked on the way out; a row that would not rebuild exactly keeps the full form
--   (attr_profile NULL), which every reader still understands.
-- * rep_point_3857 is no longer used: tiles transform rep_point instead. Its 6 MB index (per 150,000
--   water bodies) is dropped and new rows leave it empty, but the column stays for one release: the
--   app version running while this migration is applied still reads it (migrate first, then deploy,
--   with no gap). A later migration drops it.
-- Everything here and in 014-016 is backward compatible in that sense: new tables, columns, settings,
-- indexes and functions, and replaced functions keep their signatures.
-- =====================================================================
CREATE TABLE IF NOT EXISTS attr_profile (
    dataset_id integer NOT NULL REFERENCES dataset(id) ON DELETE CASCADE,
    id         integer NOT NULL,
    attrs      jsonb NOT NULL DEFAULT '{}',   -- attributes shared by every water body with this profile
    cols       jsonb NOT NULL DEFAULT '{}',   -- {"attribute": ["column", "number" | "string"]}: equal to that column
    PRIMARY KEY (dataset_id, id)
);

ALTER TABLE waterbody ADD COLUMN IF NOT EXISTS attr_profile integer;

DROP INDEX IF EXISTS waterbody_rep3857_idx;
