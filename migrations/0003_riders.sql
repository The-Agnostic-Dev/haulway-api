CREATE TABLE riders (
  id           text PRIMARY KEY,
  user_id      text NOT NULL UNIQUE REFERENCES users (id) ON DELETE CASCADE,
  city         text NOT NULL,
  vehicle_type text NOT NULL DEFAULT 'motorbike',
  plate_number text,
  status       text NOT NULL DEFAULT 'pending',
  is_online    boolean NOT NULL DEFAULT false,
  rating       numeric(3, 2) NOT NULL DEFAULT 5.00,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE rider_documents (
  id          text PRIMARY KEY,
  rider_id    text NOT NULL REFERENCES riders (id) ON DELETE CASCADE,
  kind        text NOT NULL,
  file_ref    text NOT NULL,
  status      text NOT NULL DEFAULT 'submitted',
  expires_on  date,
  note        text,
  reviewed_by text REFERENCES users (id),
  reviewed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rider_documents_rider_idx ON rider_documents (rider_id);
