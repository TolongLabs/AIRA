-- manual: widen the source CHECK without losing stable IDs or their social lookup children.
-- The previous binary can still read/insert its original sources; perform both rebuilds atomically.
CREATE TEMP TABLE saved_tool_calls AS SELECT * FROM tool_call;
CREATE TEMP TABLE saved_social_turn_lookups AS SELECT * FROM social_turn_lookup;
DROP TABLE social_turn_lookup;
DROP TABLE tool_call;

CREATE TABLE tool_call (
  id INTEGER PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES turn (turn_id),
  tool TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('model', 'command', 'policy')),
  started_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  receipt_id TEXT,
  args_shape TEXT CHECK (args_shape IS NULL OR json_valid(args_shape))
) STRICT;
INSERT INTO tool_call SELECT * FROM saved_tool_calls;
CREATE INDEX tool_call_by_turn ON tool_call (turn_id);

CREATE TABLE social_turn_lookup (
  turn_id TEXT REFERENCES turn (turn_id) ON DELETE CASCADE,
  tool_call_id INTEGER REFERENCES tool_call (id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  started_at TEXT NOT NULL,
  elapsed_ms INTEGER NOT NULL,
  platform TEXT NOT NULL,
  input_form TEXT NOT NULL,
  redirect_hops INTEGER,
  resolve_ms INTEGER,
  outcome TEXT NOT NULL,
  reason TEXT,
  attempts TEXT NOT NULL CHECK (json_valid(attempts)),
  missing_fields INTEGER NOT NULL DEFAULT 0,
  CHECK ((turn_id IS NOT NULL) + (tool_call_id IS NOT NULL) = 1)
) STRICT;
INSERT INTO social_turn_lookup SELECT * FROM saved_social_turn_lookups;
CREATE UNIQUE INDEX social_turn_lookup_intake_slot ON social_turn_lookup (turn_id, ordinal) WHERE turn_id IS NOT NULL;
CREATE UNIQUE INDEX social_turn_lookup_tool_slot ON social_turn_lookup (tool_call_id, ordinal) WHERE tool_call_id IS NOT NULL;
DROP TABLE saved_social_turn_lookups;
DROP TABLE saved_tool_calls;
