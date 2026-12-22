CREATE TABLE support_tickets (
  id           text PRIMARY KEY,
  number       serial UNIQUE,
  merchant_id  text REFERENCES merchants (id),
  order_id     text REFERENCES orders (id),
  opened_by    text REFERENCES users (id),
  assignee_id  text REFERENCES users (id),
  channel      text NOT NULL DEFAULT 'web',
  category     text NOT NULL,
  priority     text NOT NULL DEFAULT 'normal',
  subject      text NOT NULL,
  status       text NOT NULL DEFAULT 'open',
  first_response_due_at timestamptz,
  first_responded_at    timestamptz,
  resolve_due_at        timestamptz,
  resolved_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX support_tickets_status_idx ON support_tickets (status, priority);

CREATE TABLE support_messages (
  id          text PRIMARY KEY,
  ticket_id   text NOT NULL REFERENCES support_tickets (id) ON DELETE CASCADE,
  author_type text NOT NULL,
  author_id   text,
  body        text NOT NULL,
  is_internal boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX support_messages_ticket_idx ON support_messages (ticket_id, created_at);
