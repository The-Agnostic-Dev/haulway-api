CREATE TABLE merchants (
  id            text PRIMARY KEY,
  name          text NOT NULL,
  slug          text NOT NULL UNIQUE,
  contact_email text NOT NULL,
  contact_phone text NOT NULL,
  city          text NOT NULL DEFAULT 'lagos',
  status        text NOT NULL DEFAULT 'pending',
  credit_limit  numeric(12, 2) NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE merchant_members (
  merchant_id text NOT NULL REFERENCES merchants (id) ON DELETE CASCADE,
  user_id     text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role        text NOT NULL DEFAULT 'staff',
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (merchant_id, user_id)
);

-- Pickup points. Called stores everywhere in the product.
CREATE TABLE stores (
  id           text PRIMARY KEY,
  merchant_id  text NOT NULL REFERENCES merchants (id) ON DELETE CASCADE,
  name         text NOT NULL,
  address      text NOT NULL,
  city         text NOT NULL,
  lat          double precision NOT NULL,
  lng          double precision NOT NULL,
  contact_name text NOT NULL,
  contact_phone text NOT NULL,
  opens_at     time NOT NULL DEFAULT '08:00',
  closes_at    time NOT NULL DEFAULT '19:00',
  is_default   boolean NOT NULL DEFAULT false,
  archived_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stores_merchant_idx ON stores (merchant_id);
