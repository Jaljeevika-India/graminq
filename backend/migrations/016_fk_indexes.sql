-- =====================================================================
-- 016 — an index behind every link that unloading a state follows.
--
-- Deleting a boundary makes PostgreSQL clear or check every row that points to it (ON DELETE SET NULL /
-- CASCADE, and the parent link between boundaries). Without an index each deleted row meant a full scan:
-- unloading Bihar's 46,000 boundaries ran into the statement timeout on waterbody.calc_state_id.
-- =====================================================================
CREATE INDEX IF NOT EXISTS waterbody_state_idx        ON waterbody (calc_state_id);
CREATE INDEX IF NOT EXISTS admin_unit_parent_idx      ON admin_unit (parent_id);
CREATE INDEX IF NOT EXISTS admin_unit_dataset_idx     ON admin_unit (dataset_id, level);
CREATE INDEX IF NOT EXISTS plan_cluster_district_idx  ON plan_cluster (district_id);
CREATE INDEX IF NOT EXISTS plan_cluster_block_idx     ON plan_cluster (block_id);
CREATE INDEX IF NOT EXISTS import_job_dataset_idx     ON import_job (dataset_id);
