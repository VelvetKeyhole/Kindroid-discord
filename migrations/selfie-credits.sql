ALTER TABLE selfie_private.identities ADD COLUMN IF NOT EXISTS community_consent_at timestamptz;
CREATE TABLE IF NOT EXISTS selfie_private.grants (
  interaction_id text PRIMARY KEY,
  actor_id text NOT NULL,
  recipient_id text NOT NULL,
  amount integer NOT NULL CHECK(amount>0),
  granted_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  grant_day date NOT NULL DEFAULT (statement_timestamp() AT TIME ZONE 'America/Chicago')::date
);
REVOKE ALL ON selfie_private.grants FROM PUBLIC;
-- Only the per-user pending lock remains unique. Completed deliveries count against 1 + grants.
DROP INDEX IF EXISTS selfie_private.selfie_member_day;
CREATE INDEX IF NOT EXISTS selfie_member_deliveries ON selfie_private.requests(allowance_user,delivered_at);
