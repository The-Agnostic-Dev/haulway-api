CREATE TABLE incidents (
  id          text PRIMARY KEY,
  city        text NOT NULL,
  rider_id    text REFERENCES riders (id),
  order_id    text REFERENCES orders (id),
  kind        text NOT NULL,
  severity    text NOT NULL DEFAULT 'low',
  description text NOT NULL,
  status      text NOT NULL DEFAULT 'open',
  reported_by text REFERENCES users (id),
  resolved_by text REFERENCES users (id),
  resolved_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE rider_strikes (
  id         text PRIMARY KEY,
  rider_id   text NOT NULL REFERENCES riders (id) ON DELETE CASCADE,
  incident_id text REFERENCES incidents (id),
  reason     text NOT NULL,
  points     integer NOT NULL DEFAULT 1,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
