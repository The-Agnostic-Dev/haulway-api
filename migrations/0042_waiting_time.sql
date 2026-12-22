ALTER TABLE orders ADD COLUMN arrived_pickup_at timestamptz;
ALTER TABLE orders ADD COLUMN arrived_dropoff_at timestamptz;
ALTER TABLE orders ADD COLUMN waiting_minor integer NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN returned_at timestamptz;
