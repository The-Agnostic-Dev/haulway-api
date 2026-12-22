CREATE TABLE notifications (
  id          text PRIMARY KEY,
  channel     text NOT NULL,
  recipient   text NOT NULL,
  template    text NOT NULL,
  locale      text NOT NULL DEFAULT 'en',
  subject     text,
  body        text NOT NULL,
  data        jsonb NOT NULL DEFAULT '{}',
  order_id    text REFERENCES orders (id) ON DELETE CASCADE,
  user_id     text REFERENCES users (id) ON DELETE CASCADE,
  dedupe_key  text UNIQUE,
  status      text NOT NULL DEFAULT 'queued',
  attempts    integer NOT NULL DEFAULT 0,
  sent_at     timestamptz,
  read_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC);

CREATE TABLE notification_preferences (
  merchant_id text NOT NULL REFERENCES merchants (id) ON DELETE CASCADE,
  event       text NOT NULL,
  channel     text NOT NULL,
  enabled     boolean NOT NULL DEFAULT true,
  PRIMARY KEY (merchant_id, event, channel)
);
