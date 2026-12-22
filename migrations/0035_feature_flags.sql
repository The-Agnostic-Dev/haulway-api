CREATE TABLE feature_flags (
  key         text PRIMARY KEY,
  description text NOT NULL,
  enabled     boolean NOT NULL DEFAULT false,
  rollout_bps integer NOT NULL DEFAULT 0,
  cities      text[] NOT NULL DEFAULT '{}',
  merchant_ids text[] NOT NULL DEFAULT '{}',
  updated_by  text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
