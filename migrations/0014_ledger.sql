-- Double entry ledger. Every journal must sum to zero per currency.
CREATE TABLE wallets (
  id         text PRIMARY KEY,
  owner_type text NOT NULL,
  owner_id   text NOT NULL,
  kind       text NOT NULL DEFAULT 'main',
  currency   text NOT NULL,
  balance_minor bigint NOT NULL DEFAULT 0,
  held_minor    bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_type, owner_id, kind, currency)
);

CREATE TABLE ledger_journals (
  id          text PRIMARY KEY,
  kind        text NOT NULL,
  reference   text NOT NULL,
  description text NOT NULL,
  order_id    text REFERENCES orders (id),
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, reference)
);

CREATE TABLE ledger_entries (
  id           bigserial PRIMARY KEY,
  journal_id   text NOT NULL REFERENCES ledger_journals (id),
  wallet_id    text NOT NULL REFERENCES wallets (id),
  amount_minor bigint NOT NULL,
  balance_after_minor bigint NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_entries_wallet_idx ON ledger_entries (wallet_id, id DESC);
CREATE INDEX ledger_entries_journal_idx ON ledger_entries (journal_id);

CREATE TABLE wallet_holds (
  id           text PRIMARY KEY,
  wallet_id    text NOT NULL REFERENCES wallets (id),
  order_id     text REFERENCES orders (id),
  amount_minor bigint NOT NULL,
  status       text NOT NULL DEFAULT 'active',
  created_at   timestamptz NOT NULL DEFAULT now(),
  closed_at    timestamptz
);
CREATE UNIQUE INDEX wallet_holds_active_order_idx ON wallet_holds (order_id) WHERE status = 'active';
