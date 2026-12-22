CREATE TABLE hubs (
  id        text PRIMARY KEY,
  city      text NOT NULL,
  name      text NOT NULL,
  address   text NOT NULL,
  lat       double precision NOT NULL,
  lng       double precision NOT NULL,
  is_active boolean NOT NULL DEFAULT true
);
CREATE TABLE hub_parcels (
  id          text PRIMARY KEY,
  hub_id      text NOT NULL REFERENCES hubs (id),
  order_id    text NOT NULL REFERENCES orders (id),
  shelf       text,
  received_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  released_to text
);
CREATE UNIQUE INDEX hub_parcels_open_idx ON hub_parcels (order_id) WHERE released_at IS NULL;
