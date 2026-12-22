CREATE TABLE zones (
  id         text PRIMARY KEY,
  city       text NOT NULL,
  name       text NOT NULL,
  slug       text NOT NULL,
  polygon    jsonb NOT NULL,
  is_active  boolean NOT NULL DEFAULT true,
  priority   integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (city, slug)
);
ALTER TABLE orders ADD COLUMN pickup_zone_id text REFERENCES zones (id);
ALTER TABLE orders ADD COLUMN dropoff_zone_id text REFERENCES zones (id);
