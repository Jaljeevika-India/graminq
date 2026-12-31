-- =====================================================================
-- 004_functions_derive.sql — derived water-body attributes (v2) and the
-- cluster grid.  Re-applied by migrate.py on every run.
--
-- jj_derive_waterbodies(ids) computes everything into a scratch table and
-- writes each water body row ONCE.  (v1 issued ~10 UPDATEs per row, which
-- multiplied table size by dead row versions — unacceptable at national
-- scale.)
-- ---------------------------------------------------------------------

-- Point scale factor of a UTM system at p (an EPSG:4326 point): a short length measured in that
-- system is this many times its length on the ground (spherical formula, within 0.02 % of the
-- ellipsoid). 1 for any other system. Distances measured in distance_srid are divided by it, so a
-- state far from the configured zone still gets metres on the ground: Maharashtra measured in
-- Bihar's UTM 45N is about 2 % long without it, Bihar itself at most 0.13 %.
CREATE OR REPLACE FUNCTION jj_dist_scale(p geometry, p_srid integer) RETURNS double precision
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT CASE WHEN p IS NULL THEN 1::float8
                WHEN p_srid BETWEEN 32601 AND 32660 OR p_srid BETWEEN 32701 AND 32760 THEN
                    0.9996 / sqrt(1 - power(cos(radians(ST_Y(p))) * sin(radians(ST_X(p) - (6 * (p_srid % 100) - 183))), 2))
                ELSE 1::float8 END
$$;


CREATE OR REPLACE FUNCTION jj_nearest_layer_dist(p_ids bigint[], p_category text, p_col text, p_id_col text)
RETURNS void
LANGUAGE plpgsql AS $$
-- fills _jj_derive.<p_col> (and <p_id_col>) with the distance to the nearest active feature of a category
DECLARE
    d_srid integer := jj_setting('distance_srid')::int;
    max_m  double precision := coalesce(jj_setting('distance_search_max_m')::double precision, 50000);
    ds_ids integer[];
BEGIN
    SELECT array_agg(id) INTO ds_ids FROM dataset
    WHERE category = p_category AND is_active AND status <> 'deleted';
    IF ds_ids IS NULL THEN RETURN; END IF;
    -- ST_DWithin keeps the search to features near the water body (index box test first), whatever
    -- plan is chosen; nothing within max_m leaves the distance NULL (see 011_distance_search.sql)
    EXECUTE format($q$
        UPDATE _jj_derive t SET %1$I = s.d %3$s FROM (
            SELECT t2.id, nn.fid, nn.d / jj_dist_scale(t2.rp, $3) AS d
            FROM _jj_derive t2
            CROSS JOIN LATERAL (
                SELECT lf.id AS fid, ST_Distance(lf.geom_m, t2.gm) AS d
                FROM layer_feature lf
                WHERE lf.category = %2$L AND lf.dataset_id = ANY($1)
                  AND ST_DWithin(lf.geom_m, t2.gm, $2)
                ORDER BY lf.geom_m <-> t2.gm
                LIMIT 1) nn) s
        WHERE t.id = s.id $q$,
        p_col, p_category, CASE WHEN p_id_col IS NULL THEN '' ELSE format(', %I = s.fid', p_id_col) END)
    USING ds_ids, max_m, d_srid;
END $$;


CREATE OR REPLACE FUNCTION jj_derive_waterbodies(p_ids bigint[])
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
    a_srid    integer := jj_setting('area_srid')::int;
    d_srid    integer := jj_setting('distance_srid')::int;
    min_split double precision := jj_setting('split_min_area_ha')::double precision;
    near_max  double precision := jj_setting('admin_nearest_max_m')::double precision;
    admin_ds  integer[];
    lvl       text;
    n         integer;
    -- distances listed in app_setting 'frozen_distances' (e.g. 'road') are kept as they are: used by a
    -- compact online copy that has the distances but not the (large) road network itself
    frozen    text[] := string_to_array(coalesce(jj_setting('frozen_distances'), ''), ',');
BEGIN
    SELECT array_agg(id) INTO admin_ds FROM dataset
    WHERE category = 'admin' AND is_active AND status <> 'deleted';

    -- 1. scratch table: measures + representative point
    DROP TABLE IF EXISTS _jj_derive;
    CREATE TEMP TABLE _jj_derive ON COMMIT DROP AS
    SELECT w.id, w.geom,
           ST_Dimension(w.geom) = 2 AS is_area,
           CASE WHEN ST_Dimension(w.geom) = 2 THEN ST_Area(ST_Transform(w.geom, a_srid)) / 10000.0 END AS area_ha,
           CASE WHEN ST_Dimension(w.geom) = 2 THEN ST_Perimeter(w.geom::geography) END AS perim_m,   -- on the ground, any state
           CASE WHEN GeometryType(w.geom) = 'POINT' THEN w.geom ELSE ST_PointOnSurface(w.geom) END AS rp,
           ST_Transform(w.geom, d_srid) AS gm,
           NULL::integer AS state_id, NULL::integer AS district_id, NULL::integer AS block_id,
           NULL::integer AS panchayat_id, NULL::integer AS village_id,
           NULL::text AS method,
           false AS x_district, false AS x_block, false AS x_village, false AS x_panchayat,
           NULL::double precision AS road_d, NULL::bigint AS road_id,
           NULL::double precision AS river_d, NULL::double precision AS canal_d
    FROM waterbody w WHERE w.id = ANY(p_ids);
    CREATE INDEX ON _jj_derive (id);
    CREATE INDEX ON _jj_derive USING gist (rp);
    ANALYZE _jj_derive;

    -- 2. admin assignment by representative point, nearest-within fallback for boundary gaps
    IF admin_ds IS NOT NULL THEN
        FOREACH lvl IN ARRAY ARRAY['state', 'district', 'block', 'panchayat', 'village'] LOOP
            EXECUTE format($q$
                UPDATE _jj_derive t SET %1$I = s.aid FROM (
                    SELECT DISTINCT ON (t2.id) t2.id, a.id AS aid
                    FROM _jj_derive t2
                    JOIN admin_unit a ON a.level = $1 AND a.dataset_id = ANY($2) AND ST_Intersects(a.geom, t2.rp)
                    ORDER BY t2.id, a.id) s
                WHERE t.id = s.id $q$, lvl || '_id')
            USING lvl, admin_ds;
            -- The && box lets the spatial index do the search: the geography test alone cannot use it, so
            -- every water body outside the loaded boundaries (a state not loaded yet) used to be measured
            -- against every admin unit of the level (800 ponds x 45,641 villages: minutes per batch).
            -- near_max / 50,000 degrees is a superset of near_max metres below 60 degrees latitude.
            EXECUTE format($q$
                UPDATE _jj_derive t SET %1$I = s.aid, method = 'nearest' FROM (
                    SELECT t2.id, nn.id AS aid FROM _jj_derive t2
                    CROSS JOIN LATERAL (
                        SELECT a.id FROM admin_unit a
                        WHERE a.level = $1 AND a.dataset_id = ANY($2)
                          AND a.geom && ST_Expand(t2.rp, $3 / 50000.0)
                          AND ST_DWithin(a.geom::geography, t2.rp::geography, $3)
                        ORDER BY a.geom <-> t2.rp LIMIT 1) nn
                    WHERE t2.%1$I IS NULL) s
                WHERE t.id = s.id $q$, lvl || '_id')
            USING lvl, admin_ds, near_max;
        END LOOP;
    END IF;
    UPDATE _jj_derive SET method = CASE
        WHEN coalesce(village_id, block_id, district_id, state_id) IS NULL THEN 'none'
        ELSE coalesce(method, 'rep_point') END;

    -- 3. cross-boundary area allocation
    DELETE FROM waterbody_admin_split WHERE waterbody_id = ANY(p_ids);
    IF admin_ds IS NOT NULL THEN
        WITH pieces AS (
            SELECT t.id AS wid, a.id AS aid, a.level, t.geom AS wg, a.geom AS ag,
                   ST_Covers(a.geom, t.geom) AS covered
            FROM _jj_derive t
            JOIN admin_unit a ON a.level IN ('district', 'block', 'panchayat', 'village')
                             AND a.dataset_id = ANY(admin_ds) AND ST_Intersects(a.geom, t.geom)
            WHERE t.is_area
        ), crossing AS (
            SELECT wid, level FROM pieces GROUP BY wid, level HAVING NOT bool_or(covered)
        ), cut AS (
            SELECT p.wid, p.aid, p.level,
                   ST_Area(ST_Transform(ST_CollectionExtract(ST_Intersection(p.wg, p.ag), 3), a_srid)) / 10000.0 AS ha
            FROM pieces p JOIN crossing c USING (wid, level)
        ), kept AS (
            SELECT * FROM cut WHERE ha >= min_split
        ), real_cross AS (
            SELECT wid, level FROM kept GROUP BY wid, level HAVING count(*) >= 2
        )
        INSERT INTO waterbody_admin_split (waterbody_id, admin_unit_id, level, area_ha)
        SELECT k.wid, k.aid, k.level, k.ha FROM kept k JOIN real_cross r USING (wid, level);

        UPDATE _jj_derive t SET
            x_district = x.d, x_block = x.b, x_village = x.v, x_panchayat = x.p
        FROM (SELECT waterbody_id,
                     bool_or(level = 'district') AS d, bool_or(level = 'block') AS b,
                     bool_or(level = 'village') AS v, bool_or(level = 'panchayat') AS p
              FROM waterbody_admin_split WHERE waterbody_id = ANY(p_ids) GROUP BY waterbody_id) x
        WHERE t.id = x.waterbody_id;
    END IF;

    -- 4. distances to the nearest road / river / canal (polygon edge, metres)
    PERFORM jj_nearest_layer_dist(p_ids, 'road', 'road_d', 'road_id');
    PERFORM jj_nearest_layer_dist(p_ids, 'river', 'river_d', NULL);
    PERFORM jj_nearest_layer_dist(p_ids, 'canal', 'canal_d', NULL);

    -- 5. one write per water body
    UPDATE waterbody w SET
        calc_area_ha = t.area_ha, calc_perimeter_m = t.perim_m,
        rep_point = t.rp,
        calc_state_id = t.state_id, calc_district_id = t.district_id, calc_block_id = t.block_id,
        calc_panchayat_id = t.panchayat_id, calc_village_id = t.village_id, admin_assign_method = t.method,
        cross_district = t.x_district, cross_block = t.x_block, cross_village = t.x_village,
        cross_panchayat = t.x_panchayat,
        cross_boundary_flag = t.x_district OR t.x_block OR t.x_village OR t.x_panchayat,
        road_dist_m     = CASE WHEN 'road' = ANY(frozen) THEN w.road_dist_m ELSE t.road_d END,
        nearest_road_id = CASE WHEN 'road' = ANY(frozen) THEN w.nearest_road_id ELSE t.road_id END,
        river_dist_m    = CASE WHEN 'river' = ANY(frozen) THEN w.river_dist_m ELSE t.river_d END,
        canal_dist_m    = CASE WHEN 'canal' = ANY(frozen) THEN w.canal_dist_m ELSE t.canal_d END,
        derived_at = now(), updated_at = now()
    FROM _jj_derive t WHERE w.id = t.id;
    GET DIAGNOSTICS n = ROW_COUNT;

    DROP TABLE IF EXISTS _jj_derive;
    RETURN n;
END $$;


-- ---------------------------------------------------------------------
-- Cluster grid (map z 0–10, without a filter or with only states / districts /
-- blocks chosen). Cell = tile width / 6, aligned to the web-mercator tile grid
-- exactly like services/tiles.py. A cell has one row per state, district and
-- block it holds ponds of; the map adds a cell's rows up.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION jj_refresh_grid(p_max_z integer DEFAULT 10)
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
    world constant double precision := 20037508.342789244;
    zz integer;
    cell double precision;
    n integer;
BEGIN
    -- one pass over the water bodies, at the finest zoom; a cell of zoom z is exactly four cells of zoom z + 1
    -- (cell size halves, the grid is aligned), so the coarser zooms are added up from the finer ones: counts,
    -- areas and the first id exactly, the centre as the count-weighted mean (= the centroid of all the points)
    TRUNCATE waterbody_grid;
    cell := 2 * world / (2 ^ p_max_z) / 6;
    INSERT INTO waterbody_grid (z, cx, cy, state_id, district_id, block_id, n, area_ha, one_id, c)
    SELECT p_max_z, floor((ST_X(p) + world) / cell)::int, floor((ST_Y(p) + world) / cell)::int, st, di, bl,
           count(*), coalesce(sum(a), 0), min(id), ST_Centroid(ST_Collect(p))
    FROM (SELECT w.id, ST_Transform(w.rep_point, 3857) AS p, w.analysis_area_ha AS a,
                 w.calc_state_id AS st, w.calc_district_id AS di, w.calc_block_id AS bl
          FROM waterbody w
          WHERE w.rep_point IS NOT NULL
            AND w.dataset_id IN (SELECT id FROM dataset WHERE category = 'waterbody'
                                 AND is_active AND status <> 'deleted')) s
    GROUP BY 2, 3, 4, 5, 6;
    FOR zz IN REVERSE p_max_z - 1..0 LOOP
        INSERT INTO waterbody_grid (z, cx, cy, state_id, district_id, block_id, n, area_ha, one_id, c)
        SELECT zz, floor(g.cx / 2.0)::int, floor(g.cy / 2.0)::int, g.state_id, g.district_id, g.block_id,
               sum(g.n)::int, sum(g.area_ha), min(g.one_id),
               ST_SetSRID(ST_MakePoint(sum(ST_X(g.c) * g.n) / sum(g.n), sum(ST_Y(g.c) * g.n) / sum(g.n)), 3857)
        FROM waterbody_grid g WHERE g.z = zz + 1
        GROUP BY 2, 3, 4, 5, 6;
    END LOOP;
    SELECT count(*) INTO n FROM waterbody_grid;
    INSERT INTO app_state (key, value, updated_at) VALUES ('grid_refreshed_at', now()::text, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
    RETURN n;
END $$;
