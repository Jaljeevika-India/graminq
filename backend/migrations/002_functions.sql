-- =====================================================================
-- 002_functions.sql — GIS processing functions (run inside PostGIS)
--
--   jj_prepare_geom(geom, want_polygon)      validate + repair one geometry
--   jj_ingest_features(...)                  insert a batch of GeoJSON features
--   jj_derive_waterbodies(ids)               (re)compute every DERIVED column
--   jj_link_admin_units(dataset_id)          fill hierarchy/labels for admin units
--
-- Both the browser upload path (via the API) and the CLI importer end in
-- jj_derive_waterbodies(), so derived values are computed identically.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Geometry validation & repair
--   1. valid geometries are kept as-is
--   2. invalid -> ST_MakeValid (GEOS make_valid, same algorithm as Shapely)
--   3. if make_valid yields nothing usable -> ST_Buffer(g, 0) fallback
--   4. anything still empty is reported as failed (never silently dropped)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION jj_prepare_geom(
    g geometry, want_polygon boolean,
    OUT geom geometry, OUT was_invalid boolean, OUT reason text, OUT method text)
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
    fixed geometry;
BEGIN
    was_invalid := false; reason := NULL; method := NULL; geom := NULL;
    IF g IS NULL OR ST_IsEmpty(g) THEN
        reason := 'empty geometry';
        RETURN;
    END IF;

    g := ST_Force2D(g);

    IF ST_IsValid(g) THEN
        fixed := g;
    ELSE
        was_invalid := true;
        reason := ST_IsValidReason(g);
        fixed := ST_MakeValid(g);
        method := 'make_valid';
        IF want_polygon THEN
            fixed := ST_CollectionExtract(fixed, 3);
        END IF;
        IF fixed IS NULL OR ST_IsEmpty(fixed) OR NOT ST_IsValid(fixed) THEN
            fixed := ST_Buffer(g, 0);
            method := 'buffer0';
        END IF;
    END IF;

    IF want_polygon AND ST_Dimension(fixed) = 2 THEN
        fixed := ST_Multi(ST_CollectionExtract(fixed, 3));
    END IF;

    IF fixed IS NULL OR ST_IsEmpty(fixed) THEN
        geom := NULL;
        IF reason IS NULL THEN reason := 'geometry became empty after repair'; END IF;
        method := NULL;
        RETURN;
    END IF;
    geom := fixed;
END $$;

-- ---------------------------------------------------------------------
-- Batch ingest.  p_features is a JSON array of
--     {"i": <ordinal>, "p": {<source properties>}, "g": <GeoJSON geometry>}
-- Geometries are in p_srid and are transformed to EPSG:4326.
-- Field mapping comes from dataset.field_mapping:
--     id_field, type_field, area_field, name_field, class_field, code_field
-- Returns counters and the new waterbody/admin/layer ids.
-- ---------------------------------------------------------------------
-- ---------------------------------------------------------------------
-- A mapped field, tolerant of GDAL's renaming of clashing KML fields
-- ("id" -> "id2", "Name" -> "Name2") and of the reverse. Files read by the
-- CLI (GDAL) and by the browser parser therefore match the same dataset.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION jj_prop(props jsonb, field text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN field IS NULL THEN NULL ELSE coalesce(
        props ->> field,
        CASE WHEN field ~ '2$' THEN props ->> regexp_replace(field, '2$', '') END,
        props ->> (field || '2')) END
$$;

CREATE OR REPLACE FUNCTION jj_ingest_features(
    p_dataset_id integer, p_job_id integer, p_srid integer, p_features jsonb)
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    ds            dataset%ROWTYPE;
    m             jsonb;
    f             jsonb;
    props         jsonb;
    g             geometry;
    prep          record;
    sid           text;
    ref           text;
    is_dup        boolean;
    new_id        bigint;
    ids           bigint[] := '{}';
    n_recv        integer := 0;
    n_ins         integer := 0;
    n_valid       integer := 0;
    n_rep         integer := 0;
    n_fail        integer := 0;
    n_empty       integer := 0;
    n_dup         integer := 0;
    n_skip        integer := 0;
    skip_existing boolean;
    prev          record;
    want_poly     boolean;
    area_txt      text;
    -- compaction (see 008_functions_compact.sql): simplified outlines, empty attributes not stored
    tol_m         double precision := coalesce(nullif(jj_setting('compact_tolerance_m'), '')::double precision, 0);
    slim          jsonb;
BEGIN
    SELECT * INTO ds FROM dataset WHERE id = p_dataset_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'dataset % not found', p_dataset_id; END IF;
    m := ds.field_mapping;
    -- skip features already imported (same source ID at the same place), e.g. overlapping
    -- state files, a file uploaded twice, or batch files cut from a larger file. Default on.
    skip_existing := coalesce((m ->> 'skip_existing')::boolean, true);
    want_poly := ds.category IN ('waterbody', 'admin', 'wetland', 'settlement');

    -- refuse a batch where the dataset's ID field is missing from every feature: silently
    -- generating row-N ids would defeat duplicate detection (and source-ID preservation)
    IF m ->> 'id_field' IS NOT NULL AND jsonb_array_length(p_features) > 0 AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_features) e
        WHERE nullif(trim(jj_prop(e -> 'p', m ->> 'id_field')), '') IS NOT NULL) THEN
        RAISE EXCEPTION 'The ID field "%" of dataset "%" was not found in this file. Check that the file has the same structure as the dataset (or import it as a new dataset).',
            m ->> 'id_field', ds.name USING ERRCODE = 'P0001';
    END IF;

    FOR f IN SELECT * FROM jsonb_array_elements(p_features) LOOP
        n_recv := n_recv + 1;
        props := coalesce(f -> 'p', '{}'::jsonb);
        sid := nullif(trim(jj_prop(props, m ->> 'id_field')), '');
        ref := coalesce(sid, '#' || coalesce(f ->> 'i', n_recv::text));

        -- parse geometry
        BEGIN
            IF f -> 'g' IS NULL OR jsonb_typeof(f -> 'g') = 'null' THEN
                g := NULL;
            ELSE
                g := ST_SetSRID(ST_GeomFromGeoJSON((f -> 'g')::text), p_srid);
            END IF;
        EXCEPTION WHEN OTHERS THEN
            n_fail := n_fail + 1;
            INSERT INTO import_log (job_id, dataset_id, level, feature_ref, message)
            VALUES (p_job_id, p_dataset_id, 'error', ref, 'unreadable geometry: ' || SQLERRM);
            CONTINUE;
        END;

        IF g IS NULL OR ST_IsEmpty(g) THEN
            n_empty := n_empty + 1;
            INSERT INTO import_log (job_id, dataset_id, level, feature_ref, message)
            VALUES (p_job_id, p_dataset_id, 'error', ref, 'feature has no geometry');
            CONTINUE;
        END IF;

        -- validate in the source CRS (where the geometry was digitised), then transform
        prep := jj_prepare_geom(g, want_poly AND ST_Dimension(g) = 2);
        IF prep.geom IS NULL THEN
            n_fail := n_fail + 1;
            INSERT INTO import_log (job_id, dataset_id, level, feature_ref, message)
            VALUES (p_job_id, p_dataset_id, 'error', ref, 'invalid geometry could not be repaired: ' || coalesce(prep.reason, ''));
            CONTINUE;
        END IF;
        g := prep.geom;
        IF p_srid <> 4326 THEN
            g := ST_Transform(g, 4326);
        END IF;
        IF ds.category <> 'admin' THEN          -- admin boundaries stay exact (shared borders)
            g := jj_compact_geom(g, tol_m);
        END IF;
        slim := (SELECT coalesce(jsonb_object_agg(e.key, e.value), '{}') FROM jsonb_each(props) e
                 WHERE e.value NOT IN ('""'::jsonb, 'null'::jsonb));

        IF prep.was_invalid THEN
            n_rep := n_rep + 1;
            INSERT INTO import_log (job_id, dataset_id, level, feature_ref, message)
            VALUES (p_job_id, p_dataset_id, 'warning', ref,
                    format('invalid geometry repaired with %s (%s)', prep.method, prep.reason));
        ELSE
            n_valid := n_valid + 1;
        END IF;

        IF skip_existing AND sid IS NOT NULL AND ds.category = 'waterbody' THEN
            SELECT w.id, w.dataset_id INTO prev FROM waterbody w
            JOIN dataset d ON d.id = w.dataset_id AND d.status <> 'deleted'
            WHERE w.source_id = sid AND ST_DWithin(w.geom, ST_PointOnSurface(g), 0.00005)
            LIMIT 1;
            IF FOUND THEN
                n_skip := n_skip + 1;
                INSERT INTO import_log (job_id, dataset_id, level, feature_ref, message)
                VALUES (p_job_id, p_dataset_id, 'info', ref,
                        format('already imported (water body %s in dataset %s); skipped', prev.id, prev.dataset_id));
                CONTINUE;
            END IF;
        ELSIF skip_existing AND sid IS NOT NULL AND ds.category NOT IN ('waterbody', 'admin') THEN
            IF EXISTS (SELECT 1 FROM layer_feature lf WHERE lf.category = ds.category AND lf.source_id = sid) THEN
                n_skip := n_skip + 1;
                CONTINUE;
            END IF;
        END IF;

        IF ds.category = 'waterbody' THEN
            is_dup := false;
            IF sid IS NULL THEN
                sid := 'row-' || coalesce(f ->> 'i', n_recv::text);
            ELSIF EXISTS (SELECT 1 FROM waterbody WHERE dataset_id = p_dataset_id AND source_id = sid) THEN
                is_dup := true;
                n_dup := n_dup + 1;
                INSERT INTO import_log (job_id, dataset_id, level, feature_ref, message)
                VALUES (p_job_id, p_dataset_id, 'warning', ref, 'duplicate source id; feature kept and flagged');
            END IF;

            area_txt := jj_prop(props, m ->> 'area_field');
            INSERT INTO waterbody (
                dataset_id, source_id, source_name, source_type, source_area_ha,
                source_lat, source_lon, source, source_agency, source_date, original_crs,
                original_attributes, geom, geom_was_invalid, geom_invalid_reason,
                geom_repair_method, source_id_duplicate, geom_compacted)
            VALUES (
                p_dataset_id, sid,
                nullif(jj_prop(props, m ->> 'name_field'), ''),
                nullif(jj_prop(props, m ->> 'type_field'), ''),
                CASE WHEN area_txt ~ '^\s*-?[0-9]*\.?[0-9]+([eE][-+]?[0-9]+)?\s*$'
                     THEN area_txt::double precision * coalesce((m ->> 'area_factor')::double precision, 1) END,
                CASE WHEN jj_prop(props, m ->> 'lat_field') ~ '^\s*-?[0-9.]+\s*$' THEN jj_prop(props, m ->> 'lat_field')::double precision END,
                CASE WHEN jj_prop(props, m ->> 'lon_field') ~ '^\s*-?[0-9.]+\s*$' THEN jj_prop(props, m ->> 'lon_field')::double precision END,
                ds.source, ds.source_agency, ds.source_date, ds.original_crs,
                slim, g, prep.was_invalid, prep.reason, prep.method, is_dup, tol_m > 0)
            RETURNING id INTO new_id;

        ELSIF ds.category = 'admin' THEN
            IF ST_Dimension(g) <> 2 THEN
                n_fail := n_fail + 1;
                INSERT INTO import_log (job_id, dataset_id, level, feature_ref, message)
                VALUES (p_job_id, p_dataset_id, 'error', ref, 'admin boundary is not a polygon');
                CONTINUE;
            END IF;
            INSERT INTO admin_unit (dataset_id, level, name, code, original_attributes, geom)
            VALUES (p_dataset_id, coalesce(ds.admin_level, 'village'),
                    coalesce(nullif(props ->> (m ->> 'name_field'), ''), 'Unnamed'),
                    nullif(props ->> (m ->> 'code_field'), ''), props, ST_Multi(g))
            RETURNING id INTO new_id;

        ELSE
            -- geom_m (metric CRS) is filled by trigger layer_feature_geom_m
            INSERT INTO layer_feature (dataset_id, category, source_id, name, feature_class,
                                       original_attributes, geom, geom_compacted)
            VALUES (p_dataset_id, ds.category, sid,
                    nullif(props ->> (m ->> 'name_field'), ''),
                    nullif(props ->> (m ->> 'class_field'), ''),
                    slim, g, tol_m > 0)
            RETURNING id INTO new_id;
        END IF;

        n_ins := n_ins + 1;
        ids := ids || new_id;
    END LOOP;

    IF p_job_id IS NOT NULL THEN
        UPDATE import_job SET
            features_received   = features_received + n_recv,
            features_inserted   = features_inserted + n_ins,
            valid_geometries    = valid_geometries + n_valid,
            repaired_geometries = repaired_geometries + n_rep,
            failed_geometries   = failed_geometries + n_fail,
            empty_geometries    = empty_geometries + n_empty,
            duplicate_ids       = duplicate_ids + n_dup,
            features_skipped    = features_skipped + n_skip
        WHERE id = p_job_id;
    END IF;

    RETURN jsonb_build_object(
        'received', n_recv, 'inserted', n_ins, 'valid', n_valid, 'repaired', n_rep,
        'failed', n_fail, 'empty', n_empty, 'duplicates', n_dup, 'skipped', n_skip, 'ids', to_jsonb(ids));
END $$;

-- ---------------------------------------------------------------------
-- Admin hierarchy: label point, area, bbox, parents and ancestor names.
-- Explicitly supplied parent/ancestor ids are kept; missing ones are filled
-- by locating the unit's label point inside the higher-level units.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION jj_link_admin_units(p_dataset_id integer DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
    a_srid integer := jj_setting('area_srid')::int;
    n integer;
BEGIN
    UPDATE admin_unit SET
        label_point  = ST_PointOnSurface(geom),
        calc_area_ha = ST_Area(ST_Transform(geom, a_srid)) / 10000.0,
        bbox         = ARRAY[ST_XMin(geom), ST_YMin(geom), ST_XMax(geom), ST_YMax(geom)]
    WHERE (p_dataset_id IS NULL OR dataset_id = p_dataset_id);

    UPDATE admin_unit u SET state_id = s.id FROM admin_unit s
    WHERE u.state_id IS NULL AND u.level <> 'state' AND s.level = 'state'
      AND ST_Intersects(s.geom, u.label_point) AND (p_dataset_id IS NULL OR u.dataset_id = p_dataset_id);

    UPDATE admin_unit u SET district_id = s.id FROM admin_unit s
    WHERE u.district_id IS NULL AND u.level IN ('block', 'panchayat', 'village') AND s.level = 'district'
      AND ST_Intersects(s.geom, u.label_point) AND (p_dataset_id IS NULL OR u.dataset_id = p_dataset_id);

    UPDATE admin_unit u SET block_id = s.id FROM admin_unit s
    WHERE u.block_id IS NULL AND u.level IN ('panchayat', 'village') AND s.level = 'block'
      AND ST_Intersects(s.geom, u.label_point) AND (p_dataset_id IS NULL OR u.dataset_id = p_dataset_id);

    -- parent = nearest existing ancestor
    UPDATE admin_unit u SET parent_id = CASE u.level
            WHEN 'district'  THEN u.state_id
            WHEN 'block'     THEN u.district_id
            WHEN 'panchayat' THEN u.block_id
            WHEN 'village'   THEN coalesce(u.block_id, u.district_id)
        END
    WHERE u.parent_id IS NULL AND u.level <> 'state' AND (p_dataset_id IS NULL OR u.dataset_id = p_dataset_id);

    UPDATE admin_unit u SET
        state_name    = (SELECT name FROM admin_unit WHERE id = u.state_id),
        district_name = CASE WHEN u.level = 'district' THEN u.name ELSE (SELECT name FROM admin_unit WHERE id = u.district_id) END,
        block_name    = CASE WHEN u.level = 'block' THEN u.name ELSE (SELECT name FROM admin_unit WHERE id = u.block_id) END
    WHERE (p_dataset_id IS NULL OR u.dataset_id = p_dataset_id);

    UPDATE admin_unit SET state_name = name WHERE level = 'state' AND (p_dataset_id IS NULL OR dataset_id = p_dataset_id);
    UPDATE admin_unit SET district_id = id WHERE level = 'district' AND (p_dataset_id IS NULL OR dataset_id = p_dataset_id);
    UPDATE admin_unit SET block_id = id WHERE level = 'block' AND (p_dataset_id IS NULL OR dataset_id = p_dataset_id);

    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END $$;

