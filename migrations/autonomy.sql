-- Independent of memory migrations. Reapplying never changes the pause setting.
CREATE TABLE IF NOT EXISTS autonomy_control (
  singleton boolean PRIMARY KEY CHECK (singleton),
  paused boolean NOT NULL DEFAULT true
);
INSERT INTO autonomy_control(singleton) VALUES(true) ON CONFLICT DO NOTHING;

-- Twenty most recent reservations, newest first. No conversation data.
CREATE TABLE IF NOT EXISTS autonomy_reactions (
  bot_id text PRIMARY KEY,
  attempts timestamptz[] NOT NULL
);

-- Discord message IDs are globally unique. Retain claims beyond the two-minute
-- freshness window so retries and overlapping workers cannot add a third Kin.
CREATE TABLE IF NOT EXISTS autonomy_message_claims (
  message_id text PRIMARY KEY,
  bots text[] NOT NULL CHECK (cardinality(bots) BETWEEN 1 AND 2),
  claimed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS autonomy_claim_age ON autonomy_message_claims(claimed_at);

-- One statement/transaction. Serialize by bot first, then atomically claim the
-- message. A denied claim never consumes that bot's cooldown or hourly budget.
CREATE OR REPLACE FUNCTION autonomy_claim_reaction(p_bot text, p_message text)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  recent timestamptz[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM autonomy_control WHERE singleton AND NOT paused) THEN
    RETURN 'paused';
  END IF;
  INSERT INTO autonomy_reactions(bot_id, attempts) VALUES (p_bot, '{}')
    ON CONFLICT DO NOTHING;
  SELECT attempts INTO STRICT recent FROM autonomy_reactions WHERE bot_id = p_bot FOR UPDATE;
  IF recent[1] > now() - interval '2 minutes' THEN RETURN 'cooldown'; END IF;
  IF recent[20] > now() - interval '1 hour' THEN RETURN 'hourly_limit'; END IF;

  INSERT INTO autonomy_message_claims AS c(message_id, bots) VALUES (p_message, ARRAY[p_bot])
    ON CONFLICT (message_id) DO UPDATE SET bots = array_append(c.bots, p_bot)
    WHERE cardinality(c.bots) < 2 AND NOT (p_bot = ANY(c.bots));
  IF NOT FOUND THEN RETURN 'message_limit'; END IF;

  UPDATE autonomy_reactions SET attempts = ARRAY[now()] || recent[1:19] WHERE bot_id = p_bot;
  DELETE FROM autonomy_message_claims WHERE claimed_at < now() - interval '10 minutes';
  RETURN 'reserved';
END;
$$;
