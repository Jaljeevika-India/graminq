-- Farmer and owner details of a water body, typed in the app (water body page). One row per water body.
-- Personal data (names, phone): kept out of every download; shown to signed-in users only.
CREATE TABLE IF NOT EXISTS waterbody_detail (
    waterbody_id      bigint PRIMARY KEY REFERENCES waterbody(id) ON DELETE CASCADE,
    farmer_name       text,
    owner_type        text CHECK (owner_type IN ('gram_panchayat', 'government', 'private', 'community', 'other')),
    owner_name        text,
    production_amount numeric CHECK (production_amount >= 0),
    production_unit   text CHECK (production_unit IN ('kg', 'quintal', 'tonne')),   -- per year
    status            text CHECK (status IN ('active', 'leased', 'not_in_use', 'under_repair', 'disputed', 'other')),
    phone             text,
    other_info        text,
    updated_by        integer REFERENCES app_user(id) ON DELETE SET NULL,
    updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS waterbody_detail_updated_by_idx ON waterbody_detail (updated_by);
