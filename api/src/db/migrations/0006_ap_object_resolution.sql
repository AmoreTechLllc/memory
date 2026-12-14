CREATE TABLE IF NOT EXISTS ap_object_resolution (
  job_key varchar(64) PRIMARY KEY,
  object_uri varchar(3072) NOT NULL,
  activity jsonb NOT NULL,
  source_relay varchar(512),
  attempts integer NOT NULL DEFAULT 0,
  due_at timestamptz NOT NULL DEFAULT now(),
  lease varchar(36)
);
CREATE INDEX IF NOT EXISTS ap_object_resolution_due ON ap_object_resolution (due_at);
