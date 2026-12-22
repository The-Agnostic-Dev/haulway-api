CREATE TABLE payments (
  id             text PRIMARY KEY,
  merchant_id    text NOT NULL REFERENCES merchants (id),
  purpose        text NOT NULL,
  order_id       text REFERENCES orders (id),
  provider       text NOT NULL,
  provider_ref   text,
  currency       text NOT NULL,
  amount_minor   bigint NOT NULL,
  fee_minor      bigint NOT NULL DEFAULT 0,
  refunded_minor bigint NOT NULL DEFAULT 0,
  status         text NOT NULL DEFAULT 'pending',
  checkout_url   text,
  failure_reason text,
  paid_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_ref)
);
CREATE INDEX payments_merchant_idx ON payments (merchant_id, created_at DESC);

CREATE TABLE provider_events (
  id          bigserial PRIMARY KEY,
  provider    text NOT NULL,
  event_id    text NOT NULL,
  kind        text NOT NULL,
  payload     jsonb NOT NULL,
  processed_at timestamptz,
  error       text,
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, event_id)
);
