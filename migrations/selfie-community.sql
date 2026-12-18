-- Existing identity keys are Discord snowflakes. Only member rows have a name here.
ALTER TABLE selfie_private.identities
  ADD COLUMN IF NOT EXISTS member_name text,
  ADD COLUMN IF NOT EXISTS opted_in_at timestamptz;
ALTER TABLE selfie_private.control
  ADD COLUMN IF NOT EXISTS community_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS lifetime_cents integer NOT NULL DEFAULT 200 CHECK(lifetime_cents BETWEEN 0 AND 4500);
ALTER TABLE selfie_private.requests
  ADD COLUMN IF NOT EXISTS allowance_user text,
  ADD COLUMN IF NOT EXISTS delivery_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS delivered_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS selfie_member_pending ON selfie_private.requests(allowance_user)
  WHERE delivery_pending;
CREATE UNIQUE INDEX IF NOT EXISTS selfie_member_day ON selfie_private.requests
  (allowance_user, ((delivered_at AT TIME ZONE 'America/Chicago')::date))
  WHERE delivered_at IS NOT NULL AND allowance_user IS NOT NULL;
