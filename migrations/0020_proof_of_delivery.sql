CREATE TABLE delivery_proofs (
  id          text PRIMARY KEY,
  order_id    text NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  rider_id    text NOT NULL REFERENCES riders (id),
  kind        text NOT NULL,
  received_by text,
  photo_ref   text,
  lat         double precision,
  lng         double precision,
  cod_collected_minor integer,
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX delivery_proofs_order_idx ON delivery_proofs (order_id);

CREATE TABLE delivery_attempts (
  id         text PRIMARY KEY,
  order_id   text NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  rider_id   text NOT NULL REFERENCES riders (id),
  number     integer NOT NULL,
  outcome    text NOT NULL,
  reason     text,
  note       text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, number)
);
