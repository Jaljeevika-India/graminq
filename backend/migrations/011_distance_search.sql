-- Nearest road / river / canal: search only within a radius.
--
-- Without a limit, a water body far from every loaded feature (a state whose layers are not
-- loaded yet) was measured against the whole network: 80 s per river query for one large
-- reservoir in Maharashtra, against the 55 s statement limit, so browser uploads of a new state
-- stalled. The result was also meaningless ("nearest river 914 km"). Beyond this radius the
-- distance is stored as NULL: no such feature nearby, or not loaded for that area.
INSERT INTO app_setting (key, value, description) VALUES
('distance_search_max_m', '50000',
 'Nearest road / river / canal is searched within this many metres; farther (or not loaded there) is stored as no value.')
ON CONFLICT (key) DO NOTHING;

-- dataset_id and category are strongly correlated (a dataset holds one category). Without this the
-- planner multiplies their selectivities, expects a few dozen rows where there are thousands, and
-- skips the spatial index.
CREATE STATISTICS IF NOT EXISTS layer_feature_dataset_category (dependencies) ON dataset_id, category FROM layer_feature;
ANALYZE layer_feature;
