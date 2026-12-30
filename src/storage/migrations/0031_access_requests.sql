-- Managed WhatsApp access (docs/trd/access-requests.md#request-record). No column holds message text.

CREATE TABLE access_scope (
  id TEXT PRIMARY KEY,
  binding_key TEXT NOT NULL UNIQUE CHECK (length(binding_key) = 64),
  lid_key TEXT CHECK (length(lid_key) = 64),
  -- A keyed hash of the installation, account and link generation, to find the grants of an earlier binding.
  link_key TEXT NOT NULL CHECK (length(link_key) = 64),
  kind TEXT NOT NULL CHECK (kind IN ('dm', 'group')),
  state TEXT NOT NULL CHECK (state IN
    ('requested', 'activating', 'active', 'revoked', 'declined', 'blocked', 'unblocked', 'expired')),
  ambiguity TEXT CHECK (ambiguity IN ('lid_only', 'contradiction')),
  -- For the owner's screen only. Deleted when the scope expires.
  address TEXT CHECK (length(address) <= 64),
  lid TEXT CHECK (length(lid) <= 64),
  name TEXT CHECK (length(name) <= 80),
  epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  -- The verified memberships of the account in a group. 0 for a direct chat.
  membership INTEGER NOT NULL DEFAULT 0 CHECK (membership >= 0),
  policy_revision TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  declined_until TEXT,
  character TEXT CHECK (length(character) <= 128),
  -- Whole seconds, as WhatsApp stamps messages.
  cutoff INTEGER,
  allowance_ms INTEGER,
  chat_id TEXT REFERENCES chat (chat_id),
  reason TEXT CHECK (reason IN ('load_failed', 'open_failed', 'timeout', 'clock_unverified', 'restart', 'changed',
    'membership_unverified')),
  nonce TEXT,
  nonce_expires_at TEXT,
  -- The block this scope belongs to, so that unblock finds every form after the address is gone.
  block_id TEXT,
  CHECK (state <> 'active' OR (cutoff IS NOT NULL AND allowance_ms IS NOT NULL AND chat_id IS NOT NULL))
) STRICT;

CREATE INDEX access_scope_by_lid ON access_scope (lid_key);
CREATE INDEX access_scope_by_chat ON access_scope (chat_id);

CREATE TABLE access_seen (
  scope_id TEXT NOT NULL REFERENCES access_scope (id),
  mid_hash TEXT NOT NULL CHECK (length(mid_hash) = 64),
  sent_at INTEGER NOT NULL,
  -- 1 when a turn accepted the id, 0 when it was only reported before activation.
  accepted INTEGER NOT NULL CHECK (accepted IN (0, 1)),
  expires_at TEXT NOT NULL,
  PRIMARY KEY (scope_id, mid_hash)
) STRICT;

CREATE TABLE access_change (
  id INTEGER PRIMARY KEY,
  scope_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN
    ('requested', 'prepared', 'activated', 'failed', 'declined', 'blocked', 'unblocked', 'revoked', 'expired')),
  actor TEXT NOT NULL CHECK (actor IN ('sender', 'owner', 'core')),
  epoch INTEGER NOT NULL,
  at TEXT NOT NULL
) STRICT;

CREATE INDEX access_change_by_time ON access_change (action, at);

-- One row per blocked form of an address. The key is made without the account or link, so a relink keeps it.
CREATE TABLE access_block (
  block_key TEXT PRIMARY KEY CHECK (length(block_key) = 64),
  block_id TEXT NOT NULL,
  blocked_at TEXT NOT NULL
) STRICT;

CREATE INDEX access_block_by_id ON access_block (block_id);

-- A chat of the managed runtime. The floor hides window rows that are older than its grant.
CREATE TABLE access_chat (
  chat_id TEXT PRIMARY KEY REFERENCES chat (chat_id),
  history_floor INTEGER,
  -- Every address form that was approved for it, so that the chat stays managed when access_scope cannot be read.
  forms TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(forms))
) STRICT;

-- Proves that the private key file is the one the hashes above were made with.
CREATE TABLE access_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  key_check TEXT NOT NULL CHECK (length(key_check) = 64)
) STRICT;
