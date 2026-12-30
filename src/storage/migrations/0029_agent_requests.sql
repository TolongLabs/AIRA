-- People who asked for coding agent access with /dev (docs/trd/agents.md). Never holds message text.
CREATE TABLE agent_request (
  subject_id TEXT PRIMARY KEY,
  dm_chat_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'declined', 'blocked')),
  requested_at TEXT NOT NULL,
  decided_at TEXT,
  CHECK ((state = 'pending') = (decided_at IS NULL))
) STRICT;
