-- Independent of memory migrations. Reapplying never changes the pause setting.
CREATE TABLE IF NOT EXISTS autonomy_control (
  singleton boolean PRIMARY KEY CHECK (singleton),
  paused boolean NOT NULL DEFAULT true
);
INSERT INTO autonomy_control(singleton) VALUES(true) ON CONFLICT DO NOTHING;

-- Four most recent reservations, newest first. No conversation data.
CREATE TABLE IF NOT EXISTS autonomy_reactions (
  bot_id text PRIMARY KEY,
  attempts timestamptz[] NOT NULL
);
