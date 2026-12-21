-- Schema only. No reset is performed during migration or startup.
CREATE TABLE IF NOT EXISTS selfie_private.kin_usage_resets (
  chicago_day date PRIMARY KEY,
  cutoff timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((cutoff AT TIME ZONE 'America/Chicago')::date = chicago_day)
);
