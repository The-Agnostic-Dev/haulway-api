-- Cash a rider holds after collecting on delivery, until it is remitted at a hub or by transfer.
CREATE TABLE cod_collections (
  id             text PRIMARY KEY,
  order_id       text NOT NULL UNIQUE REFERENCES orders (id),
  rider_id       text NOT NULL REFERENCES riders (id),
  merchant_id    text NOT NULL REFERENCES merchants (id),
  currency       text NOT NULL,
  expected_minor bigint NOT NULL,
  collected_minor bigint NOT NULL,
  status         text NOT NULL DEFAULT 'with_rider',
  remittance_id  text,
  collected_at   timestamptz NOT NULL DEFAULT now(),
  remitted_at    timestamptz
);
CREATE INDEX cod_collections_rider_idx ON cod_collections (rider_id, status);

CREATE TABLE cod_remittances (
  id             text PRIMARY KEY,
  rider_id       text NOT NULL REFERENCES riders (id),
  currency       text NOT NULL,
  expected_minor bigint NOT NULL,
  received_minor bigint NOT NULL,
  shortage_minor bigint NOT NULL DEFAULT 0,
  method         text NOT NULL,
  received_by    text REFERENCES users (id),
  note           text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE cod_collections ADD CONSTRAINT cod_collections_remittance_fk
  FOREIGN KEY (remittance_id) REFERENCES cod_remittances (id);
