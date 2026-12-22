-- HW-118: money in v2 is integer minor units. delivery_fee stays for v1 readers and is kept in
-- step by the order service.
ALTER TABLE orders ADD COLUMN currency text NOT NULL DEFAULT 'NGN';
ALTER TABLE orders ADD COLUMN service text NOT NULL DEFAULT 'standard';
ALTER TABLE orders ADD COLUMN fee_minor integer NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN cod_minor integer NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN declared_value_minor integer NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN payment_method text NOT NULL DEFAULT 'wallet';
ALTER TABLE orders ADD COLUMN quote_id text REFERENCES quotes (id);
ALTER TABLE orders ADD COLUMN distance_m integer NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN merchant_reference text;
UPDATE orders SET fee_minor = round(delivery_fee * 100);
CREATE INDEX orders_merchant_reference_idx ON orders (merchant_id, merchant_reference);
