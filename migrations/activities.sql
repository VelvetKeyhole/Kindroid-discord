-- Optional live presence only. Independent of chat memory and reactions.
CREATE TABLE IF NOT EXISTS activity_control (
  singleton boolean PRIMARY KEY CHECK (singleton),
  mode text NOT NULL DEFAULT 'pause' CHECK (mode IN ('pause','rotate','clear'))
);
INSERT INTO activity_control(singleton) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS activity_rotation (
  bot_id text PRIMARY KEY,
  history text[] NOT NULL,
  due_ms bigint NOT NULL
);
