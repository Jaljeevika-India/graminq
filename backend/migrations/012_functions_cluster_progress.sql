-- Cluster progress follows the field work: a cluster handed to the field (assigned / in progress)
-- becomes 'in_progress' at its first survey and 'completed' once every one of its water bodies is
-- surveyed (a survey that "needs verification" counts as started, not done). It only moves forward;
-- proposed, approved, completed and dropped clusters are left to the planner.
-- Re-applied on every migrate (a "functions" file): the catch-up at the end is safe to repeat.

CREATE OR REPLACE FUNCTION jj_cluster_progress(wb_ids bigint[]) RETURNS integer
LANGUAGE sql AS $$
    WITH touched AS (
        SELECT DISTINCT cluster_id FROM plan_cluster_member WHERE waterbody_id = ANY(wb_ids)
    ), s AS (
        SELECT m.cluster_id,
               CASE WHEN count(*) FILTER (WHERE w.survey_status <> 'surveyed') = 0 THEN 'completed'
                    ELSE 'in_progress' END AS target,
               count(*) FILTER (WHERE w.survey_status <> 'not_surveyed') AS started
        FROM touched t JOIN plan_cluster_member m ON m.cluster_id = t.cluster_id
        JOIN waterbody w ON w.id = m.waterbody_id
        GROUP BY m.cluster_id
    ), moved AS (
        UPDATE plan_cluster c SET status = s.target
        FROM s
        WHERE c.id = s.cluster_id AND s.started > 0 AND c.status IN ('assigned', 'in_progress') AND c.status <> s.target
        RETURNING c.plan_id
    ), touched_plans AS (
        UPDATE cluster_plan SET updated_at = now() WHERE id IN (SELECT plan_id FROM moved) RETURNING 1
    )
    SELECT count(*)::int FROM moved
$$;

CREATE OR REPLACE FUNCTION jj_cluster_progress_trg() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM jj_cluster_progress(ARRAY[NEW.id]);
    RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS waterbody_cluster_progress ON waterbody;
CREATE TRIGGER waterbody_cluster_progress
    AFTER UPDATE OF survey_status ON waterbody
    FOR EACH ROW WHEN (OLD.survey_status IS DISTINCT FROM NEW.survey_status)
    EXECUTE FUNCTION jj_cluster_progress_trg();

-- catch up clusters whose surveys arrived before this existed
SELECT jj_cluster_progress(array_agg(m.waterbody_id))
FROM plan_cluster_member m JOIN plan_cluster c ON c.id = m.cluster_id
WHERE c.status IN ('assigned', 'in_progress');
