-- =====================================================================
-- Original attributes of a water body, stored compactly (013_multistate.sql).
-- Re-applied by migrate.py on every run.
--
-- full attributes = dataset constants (dataset.metadata.constant_attributes, 008)
--                || profile attributes || attributes rebuilt from the row's own columns (profile.cols)
--                || waterbody.original_attributes (what is unique to the row)
-- =====================================================================

-- the value of the water-body column an attribute rule points to, as text (float8 as PostgreSQL prints it)
CREATE OR REPLACE FUNCTION jj_wb_colval(p_col text, p_source_id text, p_source_name text, p_source_type text,
                                        p_area double precision, p_lat double precision, p_lon double precision)
RETURNS text LANGUAGE sql STABLE PARALLEL SAFE AS $$
    SELECT CASE p_col WHEN 'source_id' THEN p_source_id WHEN 'source_name' THEN p_source_name
                      WHEN 'source_type' THEN p_source_type WHEN 'source_area_ha' THEN p_area::text
                      WHEN 'source_lat' THEN p_lat::text WHEN 'source_lon' THEN p_lon::text END
$$;


-- profile attributes || attributes rebuilt from the row's columns || the row's own part (no table lookup)
CREATE OR REPLACE FUNCTION jj_wb_join(p_attrs jsonb, p_cols jsonb, p_rest jsonb, p_source_id text, p_source_name text,
        p_source_type text, p_area double precision, p_lat double precision, p_lon double precision)
RETURNS jsonb LANGUAGE sql STABLE PARALLEL SAFE AS $$
    SELECT coalesce(p_attrs, '{}') || coalesce((
               SELECT jsonb_object_agg(e.key, CASE e.value ->> 1 WHEN 'number' THEN to_jsonb(x.v::numeric)
                                                                ELSE to_jsonb(x.v) END)
               FROM jsonb_each(coalesce(p_cols, '{}')) e,
                    LATERAL (SELECT jj_wb_colval(e.value ->> 0, p_source_id, p_source_name, p_source_type,
                                                 p_area, p_lat, p_lon) AS v) x
               WHERE x.v IS NOT NULL), '{}')
        || coalesce(p_rest, '{}')
$$;


-- every original attribute of a water body (with the dataset's constant attributes unless p_with_constants
-- is false); rows without a profile (attr_profile NULL) are returned as stored
CREATE OR REPLACE FUNCTION jj_wb_attributes(p_ds integer, p_profile integer, p_attrs jsonb, p_source_id text,
        p_source_name text, p_source_type text, p_area double precision, p_lat double precision,
        p_lon double precision, p_with_constants boolean DEFAULT true)
RETURNS jsonb LANGUAGE sql STABLE PARALLEL SAFE AS $$
    SELECT CASE WHEN p_with_constants
                THEN coalesce((SELECT d.metadata -> 'constant_attributes' FROM dataset d WHERE d.id = p_ds), '{}')
                ELSE '{}' END
        || CASE WHEN p_profile IS NULL THEN coalesce(p_attrs, '{}')
                ELSE coalesce((SELECT jj_wb_join(ap.attrs, ap.cols, p_attrs, p_source_id, p_source_name, p_source_type,
                                                 p_area, p_lat, p_lon)
                               FROM attr_profile ap WHERE ap.dataset_id = p_ds AND ap.id = p_profile),
                              coalesce(p_attrs, '{}')) END
$$;


-- split full attributes (without dataset constants) into a profile and the rest:
--   p_keys  low-variety attributes that go into the profile
--   p_pairs {"attribute": "column"}: attributes that may equal one of the row's columns; used for this
--           row only when it does (compared as text), and only for numbers and strings
-- The profile id is a hash of the profile's content, so the same profile gets the same id in every database.
CREATE OR REPLACE FUNCTION jj_wb_encode(p_full jsonb, p_keys text[], p_pairs jsonb, p_source_id text,
        p_source_name text, p_source_type text, p_area double precision, p_lat double precision,
        p_lon double precision, OUT profile integer, OUT attrs jsonb, OUT cols jsonb, OUT rest jsonb)
LANGUAGE plpgsql STABLE PARALLEL SAFE AS $$
BEGIN
    p_full := coalesce(p_full, '{}');
    SELECT coalesce(jsonb_object_agg(e.key, jsonb_build_array(e.value #>> '{}', jsonb_typeof(p_full -> e.key))), '{}')
      INTO cols
      FROM jsonb_each(coalesce(p_pairs, '{}')) e
     WHERE p_full ? e.key AND jsonb_typeof(p_full -> e.key) IN ('number', 'string')
       AND p_full ->> e.key = jj_wb_colval(e.value #>> '{}', p_source_id, p_source_name, p_source_type,
                                           p_area, p_lat, p_lon);
    SELECT coalesce(jsonb_object_agg(k, p_full -> k), '{}') INTO attrs
      FROM unnest(coalesce(p_keys, '{}'::text[])) k
     WHERE p_full ? k AND NOT cols ? k;
    rest := p_full - ARRAY(SELECT jsonb_object_keys(attrs)) - ARRAY(SELECT jsonb_object_keys(cols));
    profile := ('x' || left(md5(attrs::text || '|' || cols::text), 8))::bit(32)::int;
END $$;
