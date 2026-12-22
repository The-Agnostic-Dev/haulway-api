CREATE TABLE bulk_uploads (
  id          text PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants (id) ON DELETE CASCADE,
  store_id    text NOT NULL REFERENCES stores (id),
  filename    text NOT NULL,
  status      text NOT NULL DEFAULT 'validating',
  total_rows  integer NOT NULL DEFAULT 0,
  valid_rows  integer NOT NULL DEFAULT 0,
  created_orders integer NOT NULL DEFAULT 0,
  created_by  text REFERENCES users (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE TABLE bulk_upload_rows (
  upload_id  text NOT NULL REFERENCES bulk_uploads (id) ON DELETE CASCADE,
  row_number integer NOT NULL,
  raw        jsonb NOT NULL,
  errors     jsonb NOT NULL DEFAULT '[]',
  order_id   text REFERENCES orders (id),
  PRIMARY KEY (upload_id, row_number)
);
