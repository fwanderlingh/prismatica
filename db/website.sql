CREATE TABLE IF NOT EXISTS website_user_presence (
  session_key TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS website_user_presence_last_seen ON website_user_presence (last_seen_at);

CREATE TABLE IF NOT EXISTS website_visit_counter (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  visits BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO website_visit_counter (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
