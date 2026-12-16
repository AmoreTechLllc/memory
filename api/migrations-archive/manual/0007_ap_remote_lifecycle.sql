ALTER TABLE ap_remote_posts
  ADD COLUMN IF NOT EXISTS revised_at timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
