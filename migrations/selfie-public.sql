CREATE TABLE IF NOT EXISTS selfie_private.public_output_consent (
  user_id text PRIMARY KEY CHECK (user_id ~ '^[1-9][0-9]{16,19}$'),
  acknowledged_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON selfie_private.public_output_consent FROM PUBLIC;
