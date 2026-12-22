-- What the payouts service picks up: one row per amount owed to a merchant or a rider.
CREATE TABLE settlement_lines (
  id            text PRIMARY KEY,
  payee_type    text NOT NULL,
  payee_id      text NOT NULL,
  order_id      text REFERENCES orders (id),
  kind          text NOT NULL,
  currency      text NOT NULL,
  amount_minor  bigint NOT NULL,
  business_date date NOT NULL,
  status        text NOT NULL DEFAULT 'open',
  payout_id     text,
  claimed_at    timestamptz,
  settled_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, payee_type, payee_id, kind)
);
CREATE INDEX settlement_lines_open_idx ON settlement_lines (business_date, currency) WHERE status = 'open';

CREATE TABLE payouts (
  id             text PRIMARY KEY,
  payee_type     text NOT NULL,
  payee_id       text NOT NULL,
  currency       text NOT NULL,
  gross_minor    bigint NOT NULL,
  fee_minor      bigint NOT NULL DEFAULT 0,
  net_minor      bigint NOT NULL,
  status         text NOT NULL,
  provider       text,
  provider_ref   text,
  bank_name      text,
  account_last4  text,
  failure_reason text,
  business_date  date NOT NULL,
  last_sequence  integer NOT NULL DEFAULT 0,
  paid_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payouts_payee_idx ON payouts (payee_type, payee_id, created_at DESC);

CREATE TABLE bank_accounts (
  id             text PRIMARY KEY,
  owner_type     text NOT NULL,
  owner_id       text NOT NULL,
  currency       text NOT NULL,
  bank_code      text NOT NULL,
  bank_name      text NOT NULL,
  account_number text NOT NULL,
  account_name   text NOT NULL,
  verified_at    timestamptz,
  is_primary     boolean NOT NULL DEFAULT false,
  archived_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bank_accounts_owner_idx ON bank_accounts (owner_type, owner_id);
