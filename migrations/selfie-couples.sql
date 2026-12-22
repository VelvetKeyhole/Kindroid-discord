BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='15s';
ALTER TABLE selfie_private.identities ADD COLUMN IF NOT EXISTS speakeasy_consent_at timestamptz;
ALTER TABLE selfie_private.requests DROP CONSTRAINT IF EXISTS requests_kin_photo_check;
ALTER TABLE selfie_private.requests ADD CONSTRAINT requests_kin_photo_check
  CHECK(kin_photo IN ('social','solo','couple'));
CREATE TABLE IF NOT EXISTS selfie_private.villa_couples (
  islander text PRIMARY KEY,
  partner text UNIQUE NOT NULL CHECK(partner<>islander),
  changed_by text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION selfie_private.clear_couple_on_exit() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM selfie_private.villa_couples WHERE islander=NEW.bot_id OR partner=NEW.bot_id;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER clear_couple_on_exit AFTER INSERT ON selfie_private.eliminated_islanders
  FOR EACH ROW EXECUTE FUNCTION selfie_private.clear_couple_on_exit();
COMMIT;
