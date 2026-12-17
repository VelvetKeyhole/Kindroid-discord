-- Separate controls and bounded metadata only. No message text or human identities.
CREATE TABLE IF NOT EXISTS proactive_control (
  singleton boolean PRIMARY KEY CHECK (singleton),
  paused boolean NOT NULL DEFAULT true
);
INSERT INTO proactive_control(singleton) VALUES (true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS proactive_channel (
  channel_id text PRIMARY KEY CHECK (channel_id IN ('1575498734324818000','1543547520444272690')),
  human_id bigint NOT NULL DEFAULT 0,
  observed_at timestamptz,
  consumed boolean NOT NULL DEFAULT true,
  available_at timestamptz NOT NULL DEFAULT now(),
  last_bot text,
  cooldowns jsonb NOT NULL DEFAULT '{}'
);
INSERT INTO proactive_channel(channel_id) VALUES ('1575498734324818000'),('1543547520444272690')
  ON CONFLICT DO NOTHING;
