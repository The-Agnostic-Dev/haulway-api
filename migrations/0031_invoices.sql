CREATE TABLE invoices (
  id            text PRIMARY KEY,
  number        text NOT NULL UNIQUE,
  merchant_id   text NOT NULL REFERENCES merchants (id),
  currency      text NOT NULL,
  period_start  date NOT NULL,
  period_end    date NOT NULL,
  subtotal_minor bigint NOT NULL,
  vat_minor     bigint NOT NULL,
  total_minor   bigint NOT NULL,
  paid_minor    bigint NOT NULL DEFAULT 0,
  status        text NOT NULL DEFAULT 'draft',
  issued_at     timestamptz,
  due_on        date,
  paid_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, period_start, period_end)
);
CREATE TABLE invoice_lines (
  id           bigserial PRIMARY KEY,
  invoice_id   text NOT NULL REFERENCES invoices (id) ON DELETE CASCADE,
  order_id     text REFERENCES orders (id),
  description  text NOT NULL,
  quantity     integer NOT NULL DEFAULT 1,
  unit_minor   bigint NOT NULL,
  amount_minor bigint NOT NULL
);
CREATE INDEX invoice_lines_invoice_idx ON invoice_lines (invoice_id);
