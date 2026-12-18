-- One request and reservation, including all participants in pending checks.
ALTER TABLE selfie_private.requests
  ADD COLUMN IF NOT EXISTS companion2_id text,
  ADD COLUMN IF NOT EXISTS companion2_revision integer,
  ADD COLUMN IF NOT EXISTS companion3_id text,
  ADD COLUMN IF NOT EXISTS companion3_revision integer;
