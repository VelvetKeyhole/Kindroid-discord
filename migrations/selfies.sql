-- Optional, standalone migration. No privileges or writes on chat or activity tables.
CREATE SCHEMA IF NOT EXISTS selfie_private;
REVOKE ALL ON SCHEMA selfie_private FROM PUBLIC;
CREATE TABLE IF NOT EXISTS selfie_private.identities (
  bot_id text PRIMARY KEY CHECK(bot_id ~ '^[1-9][0-9]{16,19}$'),
  revision integer NOT NULL DEFAULT 0,
  appearance text NOT NULL DEFAULT '' CHECK(length(appearance)<=400),
  features text NOT NULL DEFAULT '' CHECK(length(features)<=400),
  generation_revision integer CHECK(generation_revision IS NULL OR (generation_revision=revision AND revision>0))
);
CREATE TABLE IF NOT EXISTS selfie_private.files (
  file_id uuid PRIMARY KEY,
  -- AES-256-GCM: nonce, authentication tag, encrypted normalized image
  sealed bytea NOT NULL CHECK(octet_length(sealed) BETWEEN 29 AND 5242908)
);
CREATE TABLE IF NOT EXISTS selfie_private.refs (
  bot_id text NOT NULL REFERENCES selfie_private.identities,
  slot text NOT NULL CHECK(slot IN ('face','body','angle')),
  version integer NOT NULL CHECK(version>0),
  file_id uuid NOT NULL UNIQUE REFERENCES selfie_private.files,
  fingerprint text NOT NULL UNIQUE,
  mime text NOT NULL CHECK(mime='image/jpeg'),
  width integer NOT NULL, height integer NOT NULL, bytes integer NOT NULL,
  approved_by text NOT NULL, approved_at timestamptz NOT NULL DEFAULT now(),
  retired_by text, retired_at timestamptz,
  PRIMARY KEY(bot_id,slot,version)
);
CREATE UNIQUE INDEX IF NOT EXISTS selfie_one_active ON selfie_private.refs(bot_id,slot)
  WHERE retired_at IS NULL;
CREATE TABLE IF NOT EXISTS selfie_private.changes (
  bot_id text NOT NULL REFERENCES selfie_private.identities,
  revision integer NOT NULL, actor text NOT NULL, operation text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(bot_id,revision)
);
CREATE TABLE IF NOT EXISTS selfie_private.control (
  singleton boolean PRIMARY KEY CHECK(singleton),
  key_check text,
  paused boolean NOT NULL DEFAULT true,
  cooldown_seconds integer NOT NULL DEFAULT 3600 CHECK(cooldown_seconds>0),
  daily_count integer NOT NULL DEFAULT 0 CHECK(daily_count>=0),
  daily_cents integer NOT NULL DEFAULT 0 CHECK(daily_cents>=0),
  reserve_cents integer NOT NULL DEFAULT 0 CHECK(reserve_cents>=0),
  failure_limit integer NOT NULL DEFAULT 1 CHECK(failure_limit>0)
);
INSERT INTO selfie_private.control(singleton) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS selfie_private.requests (
  request_id text PRIMARY KEY, bot_id text NOT NULL REFERENCES selfie_private.identities,
  revision integer NOT NULL, reserved_cents integer NOT NULL CHECK(reserved_cents>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','failed','complete'))
);
CREATE INDEX IF NOT EXISTS selfie_request_time ON selfie_private.requests(created_at);
REVOKE ALL ON ALL TABLES IN SCHEMA selfie_private FROM PUBLIC;
