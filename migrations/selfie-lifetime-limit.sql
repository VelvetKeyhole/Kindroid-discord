-- Permit the approved ceiling without resetting the configured budget on reapplication.
ALTER TABLE selfie_private.control
  DROP CONSTRAINT control_lifetime_cents_check,
  ADD CONSTRAINT control_lifetime_cents_check CHECK (lifetime_cents BETWEEN 0 AND 15000);
