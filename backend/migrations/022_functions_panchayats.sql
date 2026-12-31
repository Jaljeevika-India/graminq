-- Assign water bodies to gram panchayats on their own.
--
-- jj_derive_waterbodies() redoes everything for a pond: every admin level, the split of its area, and the distances to the
-- nearest road / river / canal. After a panchayat layer is loaded only the panchayat part is new, and the distances are
-- the slow part (a state with millions of road segments: hours). This function does exactly the panchayat part of
-- jj_derive_waterbodies() (same rules, same settings) and nothing else, so it can be used when only panchayats changed.
--
--   SELECT jj_assign_panchayats(ARRAY[1, 2, 3]);       -- chunks of a few thousand ids; tools/assign_panchayats.py drives it
--
-- Writes only water bodies whose panchayat or panchayat-crossing flag actually changes.

CREATE OR REPLACE FUNCTION jj_assign_panchayats(p_ids bigint[])
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
    a_srid    integer := jj_setting('area_srid')::int;
    min_split double precision := jj_setting('split_min_area_ha')::double precision;
    near_max  double precision := jj_setting('admin_nearest_max_m')::double precision;
    admin_ds  integer[];
    n         integer;
BEGIN
    SELECT array_agg(id) INTO admin_ds FROM dataset
    WHERE category = 'admin' AND is_active AND status <> 'deleted';

    DROP TABLE IF EXISTS _jj_gp;
    CREATE TEMP TABLE _jj_gp ON COMMIT DROP AS
    SELECT w.id, w.geom, ST_Dimension(w.geom) = 2 AS is_area,
           coalesce(w.rep_point, CASE WHEN GeometryType(w.geom) = 'POINT' THEN w.geom ELSE ST_PointOnSurface(w.geom) END) AS rp,
           NULL::integer AS panchayat_id, false AS x
    FROM waterbody w WHERE w.id = ANY(p_ids);
    CREATE INDEX ON _jj_gp (id);
    CREATE INDEX ON _jj_gp USING gist (rp);
    ANALYZE _jj_gp;

    IF admin_ds IS NOT NULL THEN
        -- by representative point, then the nearest panchayat within admin_nearest_max_m for boundary gaps
        UPDATE _jj_gp t SET panchayat_id = s.aid FROM (
            SELECT DISTINCT ON (t2.id) t2.id, a.id AS aid
            FROM _jj_gp t2
            JOIN admin_unit a ON a.level = 'panchayat' AND a.dataset_id = ANY(admin_ds) AND ST_Intersects(a.geom, t2.rp)
            ORDER BY t2.id, a.id) s
        WHERE t.id = s.id;

        UPDATE _jj_gp t SET panchayat_id = s.aid FROM (
            SELECT t2.id, nn.id AS aid FROM _jj_gp t2
            CROSS JOIN LATERAL (
                SELECT a.id FROM admin_unit a
                WHERE a.level = 'panchayat' AND a.dataset_id = ANY(admin_ds)
                  AND a.geom && ST_Expand(t2.rp, near_max / 50000.0)
                  AND ST_DWithin(a.geom::geography, t2.rp::geography, near_max)
                ORDER BY a.geom <-> t2.rp LIMIT 1) nn
            WHERE t2.panchayat_id IS NULL) s
        WHERE t.id = s.id;
    END IF;

    -- the area of a pond across a panchayat boundary is shared between the panchayats it touches
    DELETE FROM waterbody_admin_split WHERE waterbody_id = ANY(p_ids) AND level = 'panchayat';
    IF admin_ds IS NOT NULL THEN
        WITH pieces AS (
            SELECT t.id AS wid, a.id AS aid, t.geom AS wg, a.geom AS ag, ST_Covers(a.geom, t.geom) AS covered
            FROM _jj_gp t
            JOIN admin_unit a ON a.level = 'panchayat' AND a.dataset_id = ANY(admin_ds) AND ST_Intersects(a.geom, t.geom)
            WHERE t.is_area
        ), crossing AS (
            SELECT wid FROM pieces GROUP BY wid HAVING NOT bool_or(covered)
        ), cut AS (
            SELECT p.wid, p.aid,
                   ST_Area(ST_Transform(ST_CollectionExtract(ST_Intersection(p.wg, p.ag), 3), a_srid)) / 10000.0 AS ha
            FROM pieces p JOIN crossing c USING (wid)
        ), kept AS (
            SELECT * FROM cut WHERE ha >= min_split
        ), real_cross AS (
            SELECT wid FROM kept GROUP BY wid HAVING count(*) >= 2
        )
        INSERT INTO waterbody_admin_split (waterbody_id, admin_unit_id, level, area_ha)
        SELECT k.wid, k.aid, 'panchayat', k.ha FROM kept k JOIN real_cross r USING (wid);

        UPDATE _jj_gp t SET x = true
        WHERE EXISTS (SELECT 1 FROM waterbody_admin_split s
                      WHERE s.waterbody_id = t.id AND s.level = 'panchayat');
    END IF;

    UPDATE waterbody w SET
        calc_panchayat_id   = t.panchayat_id,
        cross_panchayat     = t.x,
        cross_boundary_flag = coalesce(w.cross_district, false) OR coalesce(w.cross_block, false) OR coalesce(w.cross_village, false) OR t.x,
        updated_at          = now()
    FROM _jj_gp t
    WHERE w.id = t.id
      AND (w.calc_panchayat_id IS DISTINCT FROM t.panchayat_id OR w.cross_panchayat IS DISTINCT FROM t.x);
    GET DIAGNOSTICS n = ROW_COUNT;

    DROP TABLE IF EXISTS _jj_gp;
    RETURN n;
END $$;
