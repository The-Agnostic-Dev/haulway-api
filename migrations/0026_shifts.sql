CREATE TABLE rider_shifts (
  id          text PRIMARY KEY,
  rider_id    text NOT NULL REFERENCES riders (id) ON DELETE CASCADE,
  zone_id     text REFERENCES zones (id),
  starts_at   timestamptz NOT NULL,
  ends_at     timestamptz NOT NULL,
  status      text NOT NULL DEFAULT 'planned',
  clocked_in_at  timestamptz,
  clocked_out_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX rider_shifts_rider_idx ON rider_shifts (rider_id, starts_at);

CREATE TABLE rider_earnings (
  id           text PRIMARY KEY,
  rider_id     text NOT NULL REFERENCES riders (id),
  order_id     text REFERENCES orders (id),
  kind         text NOT NULL,
  currency     text NOT NULL,
  amount_minor integer NOT NULL,
  note         text,
  business_date date NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, kind)
);
CREATE INDEX rider_earnings_rider_idx ON rider_earnings (rider_id, business_date);
