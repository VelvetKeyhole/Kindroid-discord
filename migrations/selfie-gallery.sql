ALTER TABLE selfie_private.identities ADD COLUMN IF NOT EXISTS gallery_consent_channel text;
-- The control row serializes reservations. Keep the unique in-flight index.
CREATE INDEX IF NOT EXISTS selfie_kin_history ON selfie_private.requests
  (bot_id,kin_photo,delivered_at) WHERE kin_photo IS NOT NULL;
DROP INDEX IF EXISTS selfie_private.selfie_kin_delivered;
