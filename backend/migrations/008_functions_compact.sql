-- =====================================================================
-- Compact a dataset after import (browser upload and CLI alike):
--   * geometry: repeated points removed, simplified within compact_tolerance_m
--     (topology preserved, re-validated); area / perimeter updated to match
--   * attributes: empty values are not stored; fields with ONE value in the
--     whole dataset (state, agency, layer name…) are stored once in
--     dataset.metadata->'constant_attributes'; all other fields stay as uploaded
-- The uploaded file remains the complete source record.
-- Readers merge the constants back:  (d.metadata->'constant_attributes') || row
-- =====================================================================
CREATE OR REPLACE FUNCTION jj_compact_geom(g geometry, tol_m double precision) RETURNS geometry
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
    tol double precision;
    s geometry;
BEGIN
    IF g IS NULL OR tol_m IS NULL OR tol_m <= 0 OR GeometryType(g) IN ('POINT', 'MULTIPOINT') THEN
        RETURN g;
    END IF;
    tol := tol_m / 111320.0;                                  -- metres -> degrees (EPSG:4326)
    s := ST_SimplifyPreserveTopology(ST_RemoveRepeatedPoints(g, tol / 10), tol);
    IF s IS NULL OR ST_IsEmpty(s) OR NOT ST_IsValid(s) OR ST_Dimension(s) <> ST_Dimension(g) THEN
        RETURN g;                                             -- never trade validity for size
    END IF;
    IF ST_Dimension(g) = 2 THEN
        s := ST_Multi(s);
    END IF;
    RETURN s;
END $$;

CREATE OR REPLACE FUNCTION jj_compact_dataset(p_ds integer) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    ds       record;
    tol_m    double precision := coalesce(nullif(jj_setting('compact_tolerance_m'), '')::double precision, 0);
    tbl      text;
    mapped   text[] := '{}';
    k        text;
    consts   jsonb;
    drop_k   text[] := '{}';
    n_rows   bigint;
    n_geom   bigint := 0;
    r        record;
    before_b bigint;
    after_b  bigint;
BEGIN
    SELECT * INTO ds FROM dataset WHERE id = p_ds;
    IF NOT FOUND OR ds.category = 'admin' THEN
        RETURN jsonb_build_object('skipped', true);
    END IF;
    tbl := CASE WHEN ds.category = 'waterbody' THEN 'waterbody' ELSE 'layer_feature' END;
    consts := coalesce(ds.metadata -> 'constant_attributes', '{}');

    EXECUTE format('SELECT count(*), coalesce(sum(pg_column_size(geom) + pg_column_size(original_attributes)), 0)
                    FROM %I WHERE dataset_id = $1', tbl) INTO n_rows, before_b USING p_ds;

    -- 1. geometry (only rows not compacted yet, so appends stay cheap)
    IF tol_m > 0 THEN
        IF tbl = 'waterbody' THEN
            UPDATE waterbody w SET geom = c.g, geom_compacted = true,
                   calc_area_ha = CASE WHEN ST_Dimension(c.g) = 2
                                       THEN ST_Area(ST_Transform(c.g, jj_setting('area_srid')::int)) / 10000.0 END,
                   calc_perimeter_m = CASE WHEN ST_Dimension(c.g) = 2
                                       THEN ST_Perimeter(c.g::geography) END
            FROM (SELECT id, jj_compact_geom(geom, tol_m) AS g FROM waterbody
                  WHERE dataset_id = p_ds AND NOT geom_compacted) c
            WHERE w.id = c.id;
        ELSE
            UPDATE layer_feature SET geom = jj_compact_geom(geom, tol_m), geom_compacted = true
            WHERE dataset_id = p_ds AND NOT geom_compacted;
        END IF;
        GET DIAGNOSTICS n_geom = ROW_COUNT;
    END IF;

    -- 2. attributes with ONE value in the whole dataset are stored once (merged back on read).
    --    Everything else stays in the row exactly as uploaded (source values are never lost).
    FOR r IN EXECUTE format(
        $q$SELECT e.key, count(DISTINCT e.value) AS nv, min(e.value::text) AS v, count(*) AS n
           FROM %I t, jsonb_each(t.original_attributes) e
           WHERE t.dataset_id = $1 AND e.value NOT IN ('""'::jsonb, 'null'::jsonb)
           GROUP BY e.key$q$, tbl) USING p_ds LOOP
        IF n_rows >= 20 AND r.nv = 1 AND r.n = n_rows
           -- (NOT IN with a NULL mapping value would be NULL: compare against non-null values only)
           AND NOT (r.key = ANY(ARRAY(SELECT value FROM jsonb_each_text(coalesce(ds.field_mapping, '{}'))
                                      WHERE value IS NOT NULL)))
           AND (NOT consts ? r.key OR consts -> r.key = r.v::jsonb) THEN
            consts := consts || jsonb_build_object(r.key, r.v::jsonb);
        END IF;
    END LOOP;

    -- each row drops: empty values and values equal to the dataset constant
    EXECUTE format(
        $q$UPDATE %I t SET original_attributes = s.a FROM (
               SELECT id, coalesce((SELECT jsonb_object_agg(e.key, e.value) FROM jsonb_each(original_attributes) e
                                    WHERE e.value NOT IN ('""'::jsonb, 'null'::jsonb)
                                      AND NOT (($3 -> e.key) IS NOT NULL AND ($3 -> e.key) = e.value)), '{}') AS a
               FROM %I WHERE dataset_id = $1) s
           WHERE t.id = s.id AND t.original_attributes IS DISTINCT FROM s.a$q$, tbl, tbl)
    USING p_ds, NULL, consts;

    UPDATE dataset SET metadata = metadata || jsonb_build_object(
        'constant_attributes', consts,
        'compact_tolerance_m', tol_m)
    WHERE id = p_ds;

    EXECUTE format('SELECT coalesce(sum(pg_column_size(geom) + pg_column_size(original_attributes)), 0)
                    FROM %I WHERE dataset_id = $1', tbl) INTO after_b USING p_ds;
    RETURN jsonb_build_object('rows', n_rows, 'geometries_compacted', n_geom, 
                              'constant_attributes', consts, 'bytes_before', before_b, 'bytes_after', after_b);
END $$;
