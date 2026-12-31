-- Compact storage: every uploaded dataset is shrunk once after import (see 008_functions_compact.sql)
ALTER TABLE waterbody     ADD COLUMN IF NOT EXISTS geom_compacted boolean NOT NULL DEFAULT false;
ALTER TABLE layer_feature ADD COLUMN IF NOT EXISTS geom_compacted boolean NOT NULL DEFAULT false;

INSERT INTO app_setting (key, value, description) VALUES
 ('compact_tolerance_m', '0.5',
  'Uploads are compacted: outline points that change the shape by less than this many metres are removed '
  '(and repeated points). 0 = keep every point. Area changes by well under 0.1 %. Admin boundaries are never simplified.')
ON CONFLICT (key) DO NOTHING;
