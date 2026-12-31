-- =====================================================================
-- Fast refresh of ONE precomputed distance (road / river / canal) after
-- a layer is loaded, changed or (de)activated. Much cheaper than a full
-- jj_derive_waterbodies run, which also recomputes area and admin links.
-- Distance: polygon edge to nearest active feature, measured in distance_srid and corrected to
-- metres on the ground with jj_dist_scale (same definition as jj_derive_waterbodies).
-- =====================================================================
CREATE OR REPLACE FUNCTION jj_refresh_layer_dist(p_ids bigint[], p_category text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
    d_srid integer := jj_setting('distance_srid')::int;
    col text;
    ds_ids integer[];
    n integer;
BEGIN
    col := CASE p_category WHEN 'road' THEN 'road_dist_m' WHEN 'river' THEN 'river_dist_m'
                           WHEN 'canal' THEN 'canal_dist_m' END;
    IF col IS NULL THEN
        RAISE EXCEPTION 'No precomputed distance for category %', p_category USING ERRCODE = 'P0001';
    END IF;
    IF p_category = ANY(string_to_array(coalesce(jj_setting('frozen_distances'), ''), ',')) THEN
        RETURN 0;   -- kept as computed from the full network (compact online copy)
    END IF;
    SELECT array_agg(id) INTO ds_ids FROM dataset
    WHERE category = p_category AND is_active AND status <> 'deleted';

    IF ds_ids IS NULL THEN   -- no active layer: distance unknown
        EXECUTE format('UPDATE waterbody SET %I = NULL%s WHERE id = ANY($1)', col,
                       CASE WHEN p_category = 'road' THEN ', nearest_road_id = NULL' ELSE '' END) USING p_ids;
        GET DIAGNOSTICS n = ROW_COUNT;
        RETURN n;
    END IF;

    -- searched within distance_search_max_m (index box test first); nothing that near -> NULL, so a
    -- previously stored value is cleared rather than left stale (LEFT JOIN)
    EXECUTE format($q$
        UPDATE waterbody w SET %1$I = s.d %3$s, updated_at = now()
        FROM (
            SELECT w2.id, nn.fid, nn.d / jj_dist_scale(w2.rp, $2) AS d   -- ground metres (004_functions_derive.sql)
            FROM (SELECT id, ST_Transform(geom, $2) AS gm, coalesce(rep_point, ST_PointOnSurface(geom)) AS rp
                  FROM waterbody WHERE id = ANY($1)) w2
            LEFT JOIN LATERAL (
                SELECT lf.id AS fid, ST_Distance(lf.geom_m, w2.gm) AS d
                FROM layer_feature lf
                WHERE lf.category = %2$L AND lf.dataset_id = ANY($3)
                  AND ST_DWithin(lf.geom_m, w2.gm, $4)
                ORDER BY lf.geom_m <-> w2.gm
                LIMIT 1) nn ON true) s
        WHERE w.id = s.id $q$,
        col, p_category, CASE WHEN p_category = 'road' THEN ', nearest_road_id = s.fid' ELSE '' END)
    USING p_ids, d_srid, ds_ids, coalesce(jj_setting('distance_search_max_m')::double precision, 50000);
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END $$;
