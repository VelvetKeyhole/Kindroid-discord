CREATE TABLE IF NOT EXISTS selfie_private.eliminated_islanders (
  bot_id text PRIMARY KEY,
  changed_by text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);
