-- Group messages not sent to AIRA, kept for context chaining (docs/trd/storage.md#group-context-rows).
-- Verbatim text: never archived, cleared on forget and after records.windowDays, at most 50 rows per chat.

CREATE TABLE group_context (
  position INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  mid TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  content TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (chat_id, mid)
) STRICT;

CREATE INDEX group_context_by_chat ON group_context (chat_id, position);
