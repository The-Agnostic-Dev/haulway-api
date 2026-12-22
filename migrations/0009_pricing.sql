CREATE TABLE rate_cards (
  id               text PRIMARY KEY,
  city             text NOT NULL,
  name             text NOT NULL,
  currency         text NOT NULL,
  service          text NOT NULL DEFAULT 'standard',
  base_minor       integer NOT NULL,
  per_km_minor     integer NOT NULL,
  included_km      numeric(6, 2) NOT NULL DEFAULT 2,
  minimum_minor    integer NOT NULL,
  size_multipliers jsonb NOT NULL DEFAULT '{"small": 1, "medium": 1.25, "large": 1.6}',
  valid_from       timestamptz NOT NULL DEFAULT now(),
  valid_to         timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rate_cards_lookup_idx ON rate_cards (city, service, valid_from DESC);

CREATE TABLE merchant_rate_overrides (
  merchant_id  text NOT NULL REFERENCES merchants (id) ON DELETE CASCADE,
  rate_card_id text NOT NULL REFERENCES rate_cards (id) ON DELETE CASCADE,
  discount_bps integer NOT NULL DEFAULT 0,
  valid_until  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (merchant_id, rate_card_id)
);

CREATE TABLE surcharges (
  id          text PRIMARY KEY,
  city        text NOT NULL,
  kind        text NOT NULL,
  label       text NOT NULL,
  amount_minor integer NOT NULL DEFAULT 0,
  percent_bps  integer NOT NULL DEFAULT 0,
  rule        jsonb NOT NULL DEFAULT '{}',
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);
