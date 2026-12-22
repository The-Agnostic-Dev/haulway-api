CREATE TABLE dispatch_offers (
  id          text PRIMARY KEY,
  order_id    text NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  rider_id    text NOT NULL REFERENCES riders (id) ON DELETE CASCADE,
  round       integer NOT NULL DEFAULT 1,
  status      text NOT NULL DEFAULT 'offered',
  distance_m  integer NOT NULL,
  score       double precision NOT NULL,
  pay_minor   integer NOT NULL,
  expires_at  timestamptz NOT NULL,
  answered_at timestamptz,
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dispatch_offers_order_idx ON dispatch_offers (order_id, round);
CREATE INDEX dispatch_offers_rider_idx ON dispatch_offers (rider_id, status);

CREATE TABLE rider_locations (
  rider_id    text PRIMARY KEY REFERENCES riders (id) ON DELETE CASCADE,
  lat         double precision NOT NULL,
  lng         double precision NOT NULL,
  accuracy_m  integer,
  heading     integer,
  recorded_at timestamptz NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE location_points (
  id          bigserial PRIMARY KEY,
  rider_id    text NOT NULL REFERENCES riders (id) ON DELETE CASCADE,
  order_id    text REFERENCES orders (id) ON DELETE CASCADE,
  lat         double precision NOT NULL,
  lng         double precision NOT NULL,
  recorded_at timestamptz NOT NULL
);
CREATE INDEX location_points_order_idx ON location_points (order_id, recorded_at);
