CREATE TABLE holidays (
  city text NOT NULL,
  day  date NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (city, day)
);
CREATE TABLE service_windows (
  city       text NOT NULL,
  service    text NOT NULL,
  weekday    smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  opens_at   time NOT NULL,
  closes_at  time NOT NULL,
  cutoff_at  time,
  capacity   integer,
  PRIMARY KEY (city, service, weekday)
);
