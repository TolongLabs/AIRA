-- Reuse the irreversible native delivery ledger. Existing document readers refuse photos:
-- their report receipt is NULL. Old schemas and source enums remain unchanged.
ALTER TABLE standalone_delivery ADD COLUMN web_photo_receipt_id TEXT
  CHECK (web_photo_receipt_id IS NULL OR (
    kind = 'document' AND position = 2 AND file_sha256 IS NOT NULL AND
    report_receipt_id IS NULL AND reminder_id IS NULL AND reminder_due_at IS NULL
  ));
ALTER TABLE standalone_delivery ADD COLUMN web_photo_native_id_hash TEXT
  CHECK (web_photo_native_id_hash IS NULL OR (
    web_photo_receipt_id IS NOT NULL AND state = 'confirmed' AND length(web_photo_native_id_hash) = 64
  ));
CREATE UNIQUE INDEX standalone_web_photo_mid ON standalone_delivery (chat_id, inbound_mid)
  WHERE web_photo_receipt_id IS NOT NULL;

-- Ingress dispositions are dedup tombstones, including passes that did not create an inbound row.
-- Verbatim subject evidence is private and nullable so retention/forget can scrub it independently.
CREATE TABLE web_photo_ingress (
  chat_id TEXT NOT NULL,
  inbound_mid TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  evidence_hash TEXT NOT NULL CHECK (length(evidence_hash) = 64),
  authored_hash TEXT CHECK (authored_hash IS NULL OR length(authored_hash) = 64),
  action_hash TEXT CHECK (action_hash IS NULL OR length(action_hash) = 64),
  think INTEGER NOT NULL DEFAULT 0 CHECK (think IN (0, 1)),
  intent_kind TEXT CHECK (intent_kind IN ('positive', 'ambiguous')),
  disposition TEXT NOT NULL CHECK (disposition IN ('pass', 'owned')),
  origin TEXT CHECK (origin IN ('command', 'natural', 'clarification')),
  created_at TEXT NOT NULL,
  deadline TEXT NOT NULL,
  forget_epoch INTEGER NOT NULL,
  cancelled_at TEXT,
  subject TEXT,
  depiction TEXT,
  subject_evidence TEXT CHECK (subject_evidence IS NULL OR json_valid(subject_evidence)),
  attempt_turn_id TEXT REFERENCES turn (turn_id) ON DELETE SET NULL,
  attempt_fence TEXT,
  preparation_turn_id TEXT REFERENCES turn (turn_id) ON DELETE SET NULL,
  preparation_call_id TEXT,
  preparation_receipt_id TEXT,
  file_sha256 TEXT,
  PRIMARY KEY (chat_id, inbound_mid),
  CHECK ((disposition = 'owned') = (origin IS NOT NULL)),
  CHECK ((subject IS NULL) = (depiction IS NULL)),
  CHECK ((preparation_call_id IS NULL) = (preparation_receipt_id IS NULL)),
  CHECK ((preparation_call_id IS NULL) = (file_sha256 IS NULL))
) STRICT;
CREATE INDEX web_photo_ingress_retention ON web_photo_ingress (created_at);

CREATE TABLE web_photo_clarification (
  chat_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  origin_mid TEXT NOT NULL,
  route_id TEXT NOT NULL,
  forget_epoch INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  prompt TEXT NOT NULL,
  choices TEXT NOT NULL CHECK (json_valid(choices)),
  PRIMARY KEY (chat_id, sender_id),
  FOREIGN KEY (chat_id, origin_mid) REFERENCES web_photo_ingress (chat_id, inbound_mid) ON DELETE CASCADE
) STRICT;

-- The original running turn owns the sealed renderings; no duplicate external-send stage.
CREATE TABLE web_photo_checkpoint (
  turn_id TEXT PRIMARY KEY REFERENCES turn (turn_id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  inbound_mid TEXT NOT NULL,
  created_at TEXT NOT NULL,
  dispatch_deadline TEXT NOT NULL,
  confirmed_reply TEXT NOT NULL,
  unsent_reply TEXT NOT NULL,
  uncertain_reply TEXT NOT NULL,
  close_metadata TEXT NOT NULL CHECK (json_valid(close_metadata)),
  UNIQUE (chat_id, inbound_mid),
  FOREIGN KEY (chat_id, inbound_mid) REFERENCES web_photo_ingress (chat_id, inbound_mid) ON DELETE CASCADE
) STRICT;
