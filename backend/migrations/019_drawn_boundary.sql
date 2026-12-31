-- Boundaries drawn on the map by admins: water bodies missing from the NWIC layer, and fields, with fencing details.
-- Kept apart from the water body table, so NWIC counts and statistics do not change. Stored in the main site's
-- database (federation: /api/boundaries is answered there for every state).
CREATE TABLE IF NOT EXISTS drawn_boundary (
    id              serial PRIMARY KEY,
    kind            text NOT NULL CHECK (kind IN ('waterbody', 'field')),
    name            text,
    notes           text,
    geom            geometry(Polygon, 4326) NOT NULL,
    area_ha         double precision NOT NULL,          -- on the ellipsoid (geography)
    perimeter_m     double precision NOT NULL,
    fenced          boolean NOT NULL DEFAULT false,
    fence_type      text CHECK (fence_type IN ('barbed_wire', 'chain_link', 'wall', 'bamboo', 'live_hedge', 'other')),
    fence_height_m  numeric CHECK (fence_height_m > 0 AND fence_height_m <= 10),
    post_spacing_m  numeric CHECK (post_spacing_m > 0 AND post_spacing_m <= 50),
    gates           integer CHECK (gates >= 0 AND gates <= 100),
    created_by      integer REFERENCES app_user(id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_by      integer REFERENCES app_user(id) ON DELETE SET NULL,
    updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS drawn_boundary_geom_idx ON drawn_boundary USING gist (geom);
CREATE INDEX IF NOT EXISTS drawn_boundary_created_by_idx ON drawn_boundary (created_by);
CREATE INDEX IF NOT EXISTS drawn_boundary_updated_by_idx ON drawn_boundary (updated_by);
