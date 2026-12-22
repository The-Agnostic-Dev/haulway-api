CREATE TABLE claims (
  id              text PRIMARY KEY,
  order_id        text NOT NULL REFERENCES orders (id),
  merchant_id     text NOT NULL REFERENCES merchants (id),
  kind            text NOT NULL,
  description     text NOT NULL,
  currency        text NOT NULL,
  claimed_minor   bigint NOT NULL,
  approved_minor  bigint,
  status          text NOT NULL DEFAULT 'submitted',
  decided_by      text REFERENCES users (id),
  decided_at      timestamptz,
  decision_note   text,
  paid_at         timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, kind)
);
