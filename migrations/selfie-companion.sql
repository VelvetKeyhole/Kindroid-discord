-- A two-Kin photograph still has one reservation, owned by the invoking Kin.
ALTER TABLE selfie_private.requests
  ADD COLUMN IF NOT EXISTS companion_id text,
  ADD COLUMN IF NOT EXISTS companion_revision integer;
