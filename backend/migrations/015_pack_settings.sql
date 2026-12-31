-- =====================================================================
-- 015 — how much state packs simplify outlines (013_multistate.sql: several states on a small database).
-- The database the pack was built from keeps the full outlines; areas, perimeters, village assignment,
-- boundary splits and distances are computed there, on the full outlines, and travel in the pack as they are.
-- =====================================================================
INSERT INTO app_setting (key, value, description) VALUES
 ('pack_simplify_m', '2',
  'State packs: water-body outlines are simplified within this many metres (0 = exact; NWIC outlines come from 5.8-10 m imagery). Areas and other '
  'measures stay as computed on the full outlines.'),
 ('pack_simplify_layer_m', '5',
  'State packs: river, canal and dam lines are simplified within this many metres (0 = exact); they are drawn '
  'from OpenStreetMap tiles on the map and only used for distances to new uploads.')
ON CONFLICT (key) DO NOTHING;
