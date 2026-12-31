-- =====================================================================
-- Functions of 020_analytics.sql (re-applied on every migrate, like every *functions* file).
--
-- jj_refresh_admin_summary() rebuilds admin_wb_summary in one transaction (readers keep seeing the old rows
-- until it commits). The counting rule is the one of services/stats.py:
--   * a water body is counted once per level, in the unit that contains its representative point;
--   * area of a unit = the full area of the water bodies counted there that lie wholly inside it
--                      + the share (waterbody_admin_split) of every water body that crosses its boundary.
-- Only datasets that are active, not deleted, and of category 'waterbody' count (as in filters._datasets).
-- A state has no split rows (a pond is not cut at a state border): its area is the full area.
-- =====================================================================

CREATE OR REPLACE FUNCTION jj_summary_version() RETURNS bigint LANGUAGE sql STABLE AS $$
    SELECT coalesce(sum(n), 0)::bigint FROM summary_change
$$;

-- many rows into one with the same total (the version does not change)
CREATE OR REPLACE FUNCTION jj_compact_summary_change() RETURNS void LANGUAGE sql AS $$
    WITH d AS (DELETE FROM summary_change WHERE true RETURNING n)
    INSERT INTO summary_change (n) SELECT sum(n) FROM d HAVING count(*) > 0
$$;

CREATE OR REPLACE FUNCTION jj_refresh_admin_summary() RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
    v0 bigint;
    lvl text;
    t0 timestamptz := clock_timestamp();
    n integer;
BEGIN
    -- read the version BEFORE the data: changes committed while this runs make the version differ afterwards, so
    -- the summary then counts as stale (never the other way round)
    v0 := jj_summary_version();
    DELETE FROM admin_wb_summary;
    FOREACH lvl IN ARRAY ARRAY['state', 'district', 'block', 'village', 'panchayat'] LOOP
        EXECUTE format($q$
            INSERT INTO admin_wb_summary (unit_id, level, wb_count, area_ha)
            SELECT c.uid, %1$L, c.n, c.a_whole + coalesce(sp.a_split, 0)
            FROM (SELECT w.calc_%1$s_id AS uid, count(*)::int AS n,
                         coalesce(sum(w.analysis_area_ha) %2$s, 0) AS a_whole
                  FROM waterbody w
                  WHERE w.calc_%1$s_id IS NOT NULL
                    AND w.dataset_id IN (SELECT id FROM dataset WHERE category = 'waterbody' AND is_active AND status <> 'deleted')
                  GROUP BY 1) c
            JOIN admin_unit u ON u.id = c.uid
            LEFT JOIN (SELECT s.admin_unit_id AS uid, sum(s.area_ha) AS a_split
                       FROM waterbody_admin_split s JOIN waterbody w ON w.id = s.waterbody_id
                       WHERE s.level = %1$L
                         AND w.dataset_id IN (SELECT id FROM dataset WHERE category = 'waterbody' AND is_active AND status <> 'deleted')
                       GROUP BY 1) sp ON sp.uid = c.uid
            $q$, lvl, CASE WHEN lvl = 'state' THEN '' ELSE format('FILTER (WHERE NOT w.cross_%s)', lvl) END);
    END LOOP;

    -- villages / blocks that hold water bodies: distinct villages and blocks among the ponds assigned to the unit, counted
    -- the way the live count does (one pass over the ponds, then the small set of distinct place combinations)
    WITH t AS (
        SELECT w.calc_state_id AS st, w.calc_district_id AS di, w.calc_block_id AS bl, w.calc_village_id AS vl
        FROM waterbody w
        WHERE w.dataset_id IN (SELECT id FROM dataset WHERE category = 'waterbody' AND is_active AND status <> 'deleted')
        GROUP BY 1, 2, 3, 4),
    r AS (
        SELECT 'state' AS lvl, st AS uid, count(DISTINCT vl)::int AS vil, count(DISTINCT bl)::int AS blk FROM t WHERE st IS NOT NULL GROUP BY st
        UNION ALL SELECT 'district', di, count(DISTINCT vl)::int, count(DISTINCT bl)::int FROM t WHERE di IS NOT NULL GROUP BY di
        UNION ALL SELECT 'block', bl, count(DISTINCT vl)::int, NULL FROM t WHERE bl IS NOT NULL GROUP BY bl)
    UPDATE admin_wb_summary s SET villages = r.vil, blocks = r.blk FROM r WHERE s.level = r.lvl AND s.unit_id = r.uid;

    -- the panchayat of a village (only when panchayat boundaries are loaded: none are, for most states)
    UPDATE admin_wb_summary s SET panchayat_id = x.pid FROM (
        SELECT w.calc_village_id AS vid, mode() WITHIN GROUP (ORDER BY w.calc_panchayat_id) AS pid
        FROM waterbody w WHERE w.calc_panchayat_id IS NOT NULL AND w.calc_village_id IS NOT NULL GROUP BY 1) x
    WHERE s.unit_id = x.vid AND s.level = 'village';

    SELECT count(*) INTO n FROM admin_wb_summary;
    INSERT INTO app_state (key, value, updated_at) VALUES ('admin_summary_version', v0::text, now())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
    INSERT INTO app_state (key, value, updated_at) VALUES ('admin_summary_built_at', now()::text, now())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
    INSERT INTO app_state (key, value, updated_at)
        VALUES ('admin_summary_ms', round(extract(epoch FROM clock_timestamp() - t0) * 1000)::text, now())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
    PERFORM jj_compact_summary_change();
    RETURN n;
END $$;
