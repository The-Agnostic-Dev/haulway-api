CREATE TABLE ratings (
  id         text PRIMARY KEY,
  order_id   text NOT NULL UNIQUE REFERENCES orders (id) ON DELETE CASCADE,
  rider_id   text NOT NULL REFERENCES riders (id),
  stars      smallint NOT NULL CHECK (stars BETWEEN 1 AND 5),
  tags       text[] NOT NULL DEFAULT '{}',
  comment    text,
  hidden_at  timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ratings_rider_idx ON ratings (rider_id, created_at DESC);
ALTER TABLE riders ADD COLUMN ratings_count integer NOT NULL DEFAULT 0;
