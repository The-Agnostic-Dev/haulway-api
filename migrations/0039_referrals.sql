CREATE TABLE referral_codes (
  code        text PRIMARY KEY,
  merchant_id text NOT NULL UNIQUE REFERENCES merchants (id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE referrals (
  id             text PRIMARY KEY,
  code           text NOT NULL REFERENCES referral_codes (code),
  referred_id    text NOT NULL UNIQUE REFERENCES merchants (id) ON DELETE CASCADE,
  status         text NOT NULL DEFAULT 'signed_up',
  qualifying_deliveries integer NOT NULL DEFAULT 0,
  rewarded_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
