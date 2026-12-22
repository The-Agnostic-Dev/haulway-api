CREATE TABLE customers (
  id           text PRIMARY KEY,
  merchant_id  text NOT NULL REFERENCES merchants (id) ON DELETE CASCADE,
  name         text NOT NULL,
  phone        text NOT NULL,
  email        text,
  orders_count integer NOT NULL DEFAULT 0,
  last_order_at timestamptz,
  blocked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, phone)
);
CREATE TABLE customer_addresses (
  id          text PRIMARY KEY,
  customer_id text NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  label       text,
  address     text NOT NULL,
  lat         double precision NOT NULL,
  lng         double precision NOT NULL,
  note        text,
  last_used_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE orders ADD COLUMN customer_id text REFERENCES customers (id);
