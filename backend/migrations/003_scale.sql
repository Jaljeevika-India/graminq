-- =====================================================================
-- 003_scale.sql — multi-file imports, water network layers, national scale
-- =====================================================================

-- Derived distance to the nearest river / canal (like road_dist_m)
ALTER TABLE waterbody ADD COLUMN IF NOT EXISTS river_dist_m double precision;
ALTER TABLE waterbody ADD COLUMN IF NOT EXISTS canal_dist_m double precision;
CREATE INDEX IF NOT EXISTS waterbody_river_idx ON waterbody (river_dist_m);
CREATE INDEX IF NOT EXISTS waterbody_canal_idx ON waterbody (canal_dist_m);

-- Cross-file duplicate detection looks up source IDs across datasets
CREATE INDEX IF NOT EXISTS waterbody_source_id_idx ON waterbody (source_id);

-- Features skipped because they were already imported (multi-file / overlapping files)
ALTER TABLE import_job ADD COLUMN IF NOT EXISTS features_skipped integer NOT NULL DEFAULT 0;
ALTER TABLE import_job ADD COLUMN IF NOT EXISTS file_name text;

-- geom_m is filled on insert (one write per row instead of INSERT + UPDATE)
CREATE OR REPLACE FUNCTION jj_layer_feature_geom_m() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.geom_m IS NULL OR TG_OP = 'UPDATE' AND NEW.geom IS DISTINCT FROM OLD.geom THEN
        NEW.geom_m := ST_Transform(NEW.geom, jj_setting('distance_srid')::int);
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS layer_feature_geom_m ON layer_feature;
CREATE TRIGGER layer_feature_geom_m BEFORE INSERT OR UPDATE OF geom ON layer_feature
    FOR EACH ROW EXECUTE FUNCTION jj_layer_feature_geom_m();

CREATE INDEX IF NOT EXISTS layer_feature_river_idx ON layer_feature USING gist (geom_m) WHERE category = 'river';
CREATE INDEX IF NOT EXISTS layer_feature_cat_src_idx ON layer_feature (category, source_id);
CREATE INDEX IF NOT EXISTS layer_feature_canal_idx ON layer_feature USING gist (geom_m) WHERE category = 'canal';

-- ---------------------------------------------------------------------
-- Precomputed cluster grid for the unfiltered map at low zoom.
-- With millions of water bodies (all-India), aggregating every point per
-- tile would be slow; the grid is rebuilt after imports (jj_refresh_grid).
-- Filtered views still cluster on the fly (they touch far fewer rows).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS waterbody_grid (
    z        smallint NOT NULL,
    cx       integer  NOT NULL,
    cy       integer  NOT NULL,
    n        integer  NOT NULL,
    area_ha  double precision NOT NULL,
    one_id   bigint,
    c        geometry(Point, 3857) NOT NULL,
    PRIMARY KEY (z, cx, cy)
);
CREATE INDEX IF NOT EXISTS waterbody_grid_c_idx ON waterbody_grid USING gist (c);

CREATE TABLE IF NOT EXISTS app_state (key text PRIMARY KEY, value text, updated_at timestamptz DEFAULT now());
