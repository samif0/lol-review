-- AI clip finding (src/ai-clips.ts). Additive only.

-- Accounts allowed to use it. Filled by hand; never by code.
CREATE TABLE IF NOT EXISTS ai_clip_users (
    user_id  INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    added_at INTEGER NOT NULL
);

-- Per-user requests per UTC day, with the tokens they used. Counts only, never
-- frames, prompts or answers; pruned after 7 days.
CREATE TABLE IF NOT EXISTS ai_clip_usage (
    user_id       INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    day           TEXT    NOT NULL,                 -- 'YYYY-MM-DD' (UTC)
    requests      INTEGER NOT NULL DEFAULT 0,
    input_tokens  INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day)
);
