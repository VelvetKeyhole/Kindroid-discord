-- The original Vincent pilot used these same fixed settings. No usage backfill.
ALTER TABLE selfie_private.requests
  ADD COLUMN IF NOT EXISTS model text NOT NULL DEFAULT 'gpt-image-2.6-sunburst',
  ADD COLUMN IF NOT EXISTS quality text NOT NULL DEFAULT 'medium',
  ADD COLUMN IF NOT EXISTS dimensions text NOT NULL DEFAULT '1024x1024',
  ADD COLUMN IF NOT EXISTS input_text_tokens integer,
  ADD COLUMN IF NOT EXISTS input_image_tokens integer,
  ADD COLUMN IF NOT EXISTS output_image_tokens integer,
  ADD COLUMN IF NOT EXISTS estimated_usd_micros bigint,
  ADD COLUMN IF NOT EXISTS usage_status text NOT NULL DEFAULT 'usage_unavailable';
