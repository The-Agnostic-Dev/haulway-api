CREATE TABLE exports (
  id           text PRIMARY KEY,
  kind         text NOT NULL,
  requested_by text NOT NULL REFERENCES users (id),
  merchant_id  text REFERENCES merchants (id),
  params       jsonb NOT NULL DEFAULT '{}',
  status       text NOT NULL DEFAULT 'queued',
  row_count    integer,
  content      text,
  error        text,
  expires_at   timestamptz,
  finished_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
