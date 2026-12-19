ALTER TABLE selfie_private.identities ADD COLUMN IF NOT EXISTS social_consent_at timestamptz;
ALTER TABLE selfie_private.control ADD COLUMN IF NOT EXISTS kin_daily_cap integer NOT NULL DEFAULT 5 CHECK(kin_daily_cap>=0);
ALTER TABLE selfie_private.requests
  ADD COLUMN IF NOT EXISTS kin_photo text CHECK(kin_photo IN ('social','solo')),
  ADD COLUMN IF NOT EXISTS scene_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS selfie_kin_pending ON selfie_private.requests(bot_id,kin_photo)
  WHERE kin_photo IS NOT NULL AND delivery_pending;
CREATE UNIQUE INDEX IF NOT EXISTS selfie_kin_delivered ON selfie_private.requests
  (bot_id,kin_photo,((delivered_at AT TIME ZONE 'America/Chicago')::date))
  WHERE kin_photo IS NOT NULL AND delivered_at IS NOT NULL;
