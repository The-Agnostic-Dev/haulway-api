CREATE TABLE orders (
  id               text PRIMARY KEY,
  code             text NOT NULL UNIQUE,
  merchant_id      text NOT NULL REFERENCES merchants (id),
  store_id         text NOT NULL REFERENCES stores (id),
  city             text NOT NULL,
  status           text NOT NULL DEFAULT 'draft',
  recipient_name   text NOT NULL,
  recipient_phone  text NOT NULL,
  dropoff_address  text NOT NULL,
  dropoff_lat      double precision NOT NULL,
  dropoff_lng      double precision NOT NULL,
  dropoff_note     text,
  package_size     text NOT NULL DEFAULT 'small',
  package_note     text,
  delivery_fee     numeric(12, 2) NOT NULL DEFAULT 0,
  rider_id         text REFERENCES riders (id),
  created_by       text REFERENCES users (id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_merchant_created_idx ON orders (merchant_id, created_at DESC);
CREATE INDEX orders_status_idx ON orders (status);

CREATE TABLE order_events (
  id         bigserial PRIMARY KEY,
  order_id   text NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  type       text NOT NULL,
  from_state text,
  to_state   text,
  actor_type text NOT NULL,
  actor_id   text,
  data       jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order_idx ON order_events (order_id, id);
