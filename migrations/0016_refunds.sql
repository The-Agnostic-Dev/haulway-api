CREATE TABLE refunds (
  id           text PRIMARY KEY,
  order_id     text REFERENCES orders (id),
  payment_id   text REFERENCES payments (id),
  merchant_id  text NOT NULL REFERENCES merchants (id),
  currency     text NOT NULL,
  amount_minor bigint NOT NULL,
  destination  text NOT NULL DEFAULT 'wallet',
  reason       text NOT NULL,
  status       text NOT NULL DEFAULT 'requested',
  requested_by text REFERENCES users (id),
  approved_by  text REFERENCES users (id),
  approved_at  timestamptz,
  completed_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refunds_merchant_idx ON refunds (merchant_id, created_at DESC);
CREATE INDEX refunds_order_idx ON refunds (order_id);
