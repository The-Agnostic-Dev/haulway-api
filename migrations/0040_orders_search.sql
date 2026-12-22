CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX orders_recipient_trgm_idx ON orders USING gin (recipient_name gin_trgm_ops);
CREATE INDEX orders_phone_idx ON orders (recipient_phone);
