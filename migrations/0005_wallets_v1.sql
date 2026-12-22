-- First wallet: one balance column in naira. Replaced by the ledger in 0014, kept for the
-- merchant plugin which still reads /v1/wallet.
CREATE TABLE merchant_wallets (
  merchant_id text PRIMARY KEY REFERENCES merchants (id) ON DELETE CASCADE,
  balance     numeric(14, 2) NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE wallet_entries (
  id          bigserial PRIMARY KEY,
  merchant_id text NOT NULL REFERENCES merchants (id) ON DELETE CASCADE,
  amount      numeric(14, 2) NOT NULL,
  kind        text NOT NULL,
  reference   text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
