-- Agents MCP (docs/trd/agents.md). Names, states, ids and times only. Texts live in the spool, never here.
CREATE TABLE agent_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epoch INTEGER NOT NULL
) STRICT;
INSERT INTO agent_state (id, epoch) VALUES (1, 0);

CREATE TABLE agent_person (
  subject_id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('allowed', 'removed')),
  dm_chat_id TEXT,
  changed_by TEXT NOT NULL,
  changed_at TEXT NOT NULL
) STRICT;

-- Other WhatsApp ids of an allowed person, from the bridge's own phone-to-LID evidence. One id, one person.
CREATE TABLE agent_alias (
  wa_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL REFERENCES agent_person (subject_id) ON DELETE CASCADE,
  conflicted INTEGER NOT NULL DEFAULT 0 CHECK (conflicted IN (0, 1)),
  seen_at TEXT NOT NULL
) STRICT;

CREATE TABLE agent_group (
  chat_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  checked_at TEXT NOT NULL
) STRICT;

-- Allowed people only. Other participants are never stored.
CREATE TABLE agent_member (
  chat_id TEXT NOT NULL REFERENCES agent_group (chat_id) ON DELETE CASCADE,
  subject_id TEXT NOT NULL REFERENCES agent_person (subject_id) ON DELETE CASCADE,
  PRIMARY KEY (chat_id, subject_id)
) STRICT;

CREATE TABLE agent_client (
  client_id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('document', 'registered')),
  app TEXT NOT NULL,
  redirect_uris TEXT NOT NULL CHECK (json_valid(redirect_uris)),
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL
) STRICT;

CREATE TABLE agent_connection (
  connection_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL REFERENCES agent_person (subject_id) ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES agent_client (client_id),
  machine TEXT NOT NULL,
  app TEXT NOT NULL,
  -- The address that issued it. It works at no other.
  resource TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'ended')),
  end_reason TEXT CHECK (end_reason IN ('user', 'operator', 'client', 'key_reuse', 'restore')),
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  ended_at TEXT,
  CHECK ((state = 'ended') = (ended_at IS NOT NULL)),
  CHECK ((state = 'ended') = (end_reason IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX agent_connection_live ON agent_connection (subject_id, machine, app) WHERE state = 'active';

CREATE TABLE agent_login (
  login_id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('coded', 'claimed', 'approved', 'issued', 'redeemed', 'denied', 'expired')),
  client_id TEXT NOT NULL REFERENCES agent_client (client_id),
  redirect_uri TEXT NOT NULL,
  address_hash TEXT,
  resource TEXT,
  client_state TEXT,
  code_challenge TEXT NOT NULL,
  cookie_hash TEXT NOT NULL CHECK (length(cookie_hash) = 64),
  machine TEXT NOT NULL,
  link_code TEXT NOT NULL,
  subject_id TEXT REFERENCES agent_person (subject_id) ON DELETE CASCADE,
  grant_hash TEXT UNIQUE CHECK (grant_hash IS NULL OR length(grant_hash) = 64),
  connection_id TEXT REFERENCES agent_connection (connection_id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  CHECK (state NOT IN ('claimed', 'approved', 'issued', 'redeemed') OR subject_id IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX agent_login_code ON agent_login (link_code) WHERE state IN ('coded', 'claimed', 'approved');

CREATE TABLE agent_token (
  token_hash TEXT PRIMARY KEY CHECK (length(token_hash) = 64),
  connection_id TEXT NOT NULL REFERENCES agent_connection (connection_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  replaced_at TEXT
) STRICT;
CREATE INDEX agent_token_by_connection ON agent_token (connection_id);

CREATE TABLE agent_session (
  session_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES agent_connection (connection_id) ON DELETE CASCADE,
  client_key TEXT NOT NULL CHECK (length(client_key) = 64),
  name TEXT NOT NULL,
  project TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('working', 'needs_you', 'idle', 'failed')),
  status_only INTEGER NOT NULL DEFAULT 0 CHECK (status_only IN (0, 1)),
  state_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  UNIQUE (connection_id, client_key)
) STRICT;
CREATE INDEX agent_session_seen ON agent_session (last_seen_at);

CREATE TABLE agent_share (
  session_id TEXT NOT NULL REFERENCES agent_session (session_id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  shown_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (session_id, chat_id)
) STRICT;
CREATE INDEX agent_share_by_chat ON agent_share (chat_id);

-- Everything that needs `send K7`: an instruction, a file request or a group post.
CREATE TABLE agent_draft (
  draft_id TEXT PRIMARY KEY,
  session_id TEXT REFERENCES agent_session (session_id) ON DELETE SET NULL,
  sender_subject_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  want TEXT NOT NULL CHECK (want IN ('message', 'file', 'group_post')),
  target_chat_id TEXT NOT NULL,
  confirm_code TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'confirmed', 'cancelled', 'lapsed')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  CHECK (session_id IS NOT NULL OR state <> 'open')
) STRICT;
-- Not only open ones: a row lives 24 hours, so its code cannot come back sooner.
CREATE UNIQUE INDEX agent_draft_code ON agent_draft (sender_subject_id, confirm_code);

CREATE TABLE agent_message (
  message_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_session (session_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('instruction', 'answer', 'finished', 'failed', 'question')),
  state TEXT NOT NULL,
  sender_subject_id TEXT,
  origin_chat_id TEXT,
  origin_mid TEXT,
  question_id TEXT REFERENCES agent_message (message_id) ON DELETE SET NULL,
  operation_id TEXT,
  delivery TEXT CHECK (delivery IN ('dm', 'dm_and_group', 'list_only', 'held')),
  reserved_by TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  text_expires_at TEXT NOT NULL,
  picked_up_at TEXT,
  settled_at TEXT,
  CHECK ((kind IN ('instruction', 'answer') AND state IN ('waiting', 'reserved', 'picked_up', 'expired', 'cancelled'))
    OR (kind IN ('finished', 'failed') AND state = 'noted')
    OR (kind = 'question' AND state IN ('open', 'answered', 'closed', 'expired'))),
  CHECK ((kind IN ('instruction', 'answer')) = (sender_subject_id IS NOT NULL)),
  CHECK ((state = 'reserved') = (reserved_by IS NOT NULL))
) STRICT;
CREATE INDEX agent_message_live ON agent_message (session_id, created_at) WHERE state IN ('waiting', 'reserved', 'open');
CREATE UNIQUE INDEX agent_message_origin ON agent_message (origin_chat_id, origin_mid) WHERE origin_mid IS NOT NULL;
CREATE UNIQUE INDEX agent_message_operation ON agent_message (session_id, operation_id) WHERE operation_id IS NOT NULL;

-- What became of a person's message, until they were told. No text. It outlives the session.
CREATE TABLE agent_outcome (
  message_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL REFERENCES agent_person (subject_id) ON DELETE CASCADE,
  session_name TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('picked_up', 'expired', 'cancelled')),
  at TEXT NOT NULL
) STRICT;
CREATE INDEX agent_outcome_by_person ON agent_outcome (subject_id, at);

-- "Update us here": the next result of one shared session, once, in one group.
CREATE TABLE agent_group_post (
  post_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_session (session_id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  origin_mid TEXT,
  state TEXT NOT NULL CHECK (state IN ('armed', 'used', 'expired', 'cancelled')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX agent_group_post_armed ON agent_group_post (session_id, chat_id) WHERE state = 'armed';

CREATE TABLE agent_file (
  file_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL UNIQUE REFERENCES agent_message (message_id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES agent_connection (connection_id) ON DELETE CASCADE,
  target_chat_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('requested', 'issued', 'uploading', 'stored', 'sent', 'cancelled', 'expired')),
  upload_hash TEXT UNIQUE CHECK (upload_hash IS NULL OR length(upload_hash) = 64),
  upload_expires_at TEXT,
  tries INTEGER NOT NULL DEFAULT 0 CHECK (tries <= 3),
  bytes INTEGER,
  name TEXT,
  expires_at TEXT NOT NULL,
  CHECK ((state IN ('issued', 'uploading')) = (upload_hash IS NOT NULL))
) STRICT;

-- A card belongs to a session. The last CHECK makes the database refuse to delete a session that still has a sendable
-- card, so nobody can forget to cancel first. A reply, such as "Machine Disconnected", needs no session.
CREATE TABLE agent_outbox (
  delivery_id TEXT PRIMARY KEY,
  class TEXT NOT NULL CHECK (class IN ('card', 'reply')),
  chat_id TEXT NOT NULL,
  session_id TEXT REFERENCES agent_session (session_id) ON DELETE SET NULL,
  -- The agent_message or agent_draft it shows, or the last agent_outcome.at that a list shows.
  about TEXT,
  file_id TEXT REFERENCES agent_file (file_id) ON DELETE SET NULL,
  moment TEXT NOT NULL,
  variant INTEGER,
  page INTEGER,
  reason TEXT,
  for_subject_id TEXT NOT NULL,
  reply_to_mid TEXT,
  -- Set at the claim: an HMAC of the first 500 characters, which is what a WhatsApp quote carries.
  preview_hash TEXT CHECK (preview_hash IS NULL OR length(preview_hash) = 64),
  state TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'confirmed', 'failed', 'unknown', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  not_before TEXT NOT NULL,
  text_expires_at TEXT NOT NULL,
  claimed_at TEXT,
  finished_at TEXT,
  CHECK (class = 'reply' OR session_id IS NOT NULL OR state NOT IN ('pending', 'failed'))
) STRICT;
CREATE INDEX agent_outbox_due ON agent_outbox (not_before, created_at) WHERE state = 'pending';
CREATE INDEX agent_outbox_unsettled ON agent_outbox (chat_id) WHERE state IN ('claimed', 'unknown');

-- The WhatsApp id of every agent message sent. It outlives the text and the session, so that a late quote is still
-- known as agent text and never reaches a model.
CREATE TABLE agent_native (
  chat_id TEXT NOT NULL,
  native_mid TEXT NOT NULL,
  session_id TEXT REFERENCES agent_session (session_id) ON DELETE SET NULL,
  about TEXT,
  moment TEXT NOT NULL,
  for_subject_id TEXT,
  sent_at TEXT NOT NULL,
  -- Empty while the session exists. Then one year on.
  kept_until TEXT,
  PRIMARY KEY (chat_id, native_mid)
) STRICT;

-- One row per event the adapter handed over. A repeat does nothing.
CREATE TABLE agent_inbound (
  chat_id TEXT NOT NULL,
  mid TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (chat_id, mid)
) STRICT;

-- What the numbers and letters in a person's last /dev list meant.
CREATE TABLE agent_listing (
  subject_id TEXT PRIMARY KEY REFERENCES agent_person (subject_id) ON DELETE CASCADE,
  sessions TEXT NOT NULL CHECK (json_valid(sessions)),
  groups TEXT NOT NULL CHECK (json_valid(groups)),
  created_at TEXT NOT NULL
) STRICT;

-- Bounded per-person policy history. Never store guessed codes, addresses, or error strings.
CREATE TABLE agent_event (
  subject_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE INDEX agent_event_by_subject ON agent_event (subject_id, kind, at);

ALTER TABLE turn ADD COLUMN source TEXT NOT NULL DEFAULT 'chat' CHECK (source IN ('chat', 'agents'));
ALTER TABLE turn ADD COLUMN request_chars INTEGER;
