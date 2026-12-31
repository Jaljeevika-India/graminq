-- =====================================================================
-- Register states and tag datasets with their state (state packs).
-- Called after every import; cheap and idempotent.
-- =====================================================================
CREATE OR REPLACE FUNCTION jj_tag_states() RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
    n integer := 0;
BEGIN
    -- every state outline is a state (new state boundaries register themselves as loaded)
    INSERT INTO state_pack (state_unit_id, name, status, loaded_at)
    SELECT id, name, 'loaded', now() FROM admin_unit WHERE level = 'state'
    ON CONFLICT (state_unit_id) DO NOTHING;

    -- boundary datasets: the state of their units
    UPDATE dataset d SET state_unit_id = s.sid FROM (
        SELECT u.dataset_id, coalesce(min(u.state_id), min(u.id) FILTER (WHERE u.level = 'state')) AS sid
        FROM admin_unit u GROUP BY u.dataset_id) s
    WHERE d.id = s.dataset_id AND d.category = 'admin' AND d.state_unit_id IS NULL AND s.sid IS NOT NULL;
    GET DIAGNOSTICS n = ROW_COUNT;

    -- water-body datasets: the state most of their water bodies fall in
    UPDATE dataset d SET state_unit_id = s.sid FROM (
        SELECT dataset_id, mode() WITHIN GROUP (ORDER BY calc_state_id) AS sid
        FROM waterbody WHERE calc_state_id IS NOT NULL
          AND dataset_id IN (SELECT id FROM dataset WHERE state_unit_id IS NULL AND category = 'waterbody')
        GROUP BY dataset_id) s
    WHERE d.id = s.dataset_id;

    -- reference layers: the state containing the middle of their extent
    UPDATE dataset d SET state_unit_id = (
        SELECT u.id FROM admin_unit u
        WHERE u.level = 'state' AND ST_Intersects(u.geom, (
            SELECT ST_SetSRID(ST_PointOnSurface(ST_Extent(lf.geom)::geometry), 4326)
            FROM layer_feature lf WHERE lf.dataset_id = d.id))
        LIMIT 1)
    WHERE d.state_unit_id IS NULL AND d.category NOT IN ('admin', 'waterbody') AND d.status <> 'deleted';
    RETURN n;
END $$;
