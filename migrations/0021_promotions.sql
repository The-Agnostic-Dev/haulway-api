CREATE TABLE promotions (
  id               text PRIMARY KEY,
  code             text NOT NULL UNIQUE,
  description      text NOT NULL,
  city             text,
  percent_bps      integer NOT NULL DEFAULT 0,
  amount_minor     integer NOT NULL DEFAULT 0,
  max_discount_minor integer,
  min_total_minor  integer NOT NULL DEFAULT 0,
  max_redemptions  integer,
  per_merchant_limit integer NOT NULL DEFAULT 1,
  first_order_only boolean NOT NULL DEFAULT false,
  starts_at        timestamptz NOT NULL,
  ends_at          timestamptz,
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE promotion_redemptions (
  id             text PRIMARY KEY,
  promotion_id   text NOT NULL REFERENCES promotions (id),
  merchant_id    text NOT NULL REFERENCES merchants (id),
  order_id       text NOT NULL REFERENCES orders (id),
  discount_minor integer NOT NULL,
  released_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (promotion_id, order_id)
);
