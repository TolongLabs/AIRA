ALTER TABLE web_photo_ingress ADD COLUMN quote_identity_hash TEXT
  CHECK (quote_identity_hash IS NULL OR length(quote_identity_hash) = 64);

-- A selected deictic request can consume only the clarification verified at admission.
ALTER TABLE web_photo_ingress ADD COLUMN selected_clarification_origin_hash TEXT
  CHECK (selected_clarification_origin_hash IS NULL OR (
    disposition = 'owned' AND gate_kind = 'clarification_candidate' AND length(selected_clarification_origin_hash) = 64
  ));

-- A later preflight can find an already answered inbound, even in the same clock millisecond.
-- Older writers omit this flag and cannot retroactively make an ordinary exchange receipt-eligible.
ALTER TABLE web_photo_ingress ADD COLUMN ordinary_receipt_eligible INTEGER NOT NULL DEFAULT 0
  CHECK (ordinary_receipt_eligible IN (0, 1));

-- An ordinary native send has no claim or delivery row. Both sides of its authored exchange must survive.
CREATE TABLE ordinary_text_receipt (
  chat_id TEXT NOT NULL,
  inbound_mid TEXT NOT NULL,
  native_mid TEXT NOT NULL,
  user_message_id INTEGER NOT NULL REFERENCES session_message (id) ON DELETE CASCADE,
  session_message_id INTEGER NOT NULL REFERENCES session_message (id) ON DELETE CASCADE,
  bubble_index INTEGER NOT NULL CHECK (bubble_index BETWEEN 0 AND 31),
  source_sha256 TEXT NOT NULL CHECK (length(source_sha256) = 64),
  text_sha256 TEXT NOT NULL CHECK (length(text_sha256) = 64),
  preview_sha256 TEXT NOT NULL CHECK (length(preview_sha256) = 64),
  conflicted INTEGER NOT NULL DEFAULT 0 CHECK (conflicted IN (0, 1)),
  forget_epoch INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (chat_id, native_mid),
  UNIQUE (chat_id, inbound_mid, bubble_index),
  UNIQUE (session_message_id, bubble_index),
  FOREIGN KEY (chat_id, inbound_mid) REFERENCES web_photo_ingress (chat_id, inbound_mid) ON DELETE CASCADE
) STRICT;
CREATE INDEX ordinary_text_receipt_user ON ordinary_text_receipt (user_message_id);
CREATE INDEX ordinary_text_receipt_expiry ON ordinary_text_receipt (expires_at);
-- Shared native identity checks run on every receipt. Existing image hashes may include historic duplicates.
CREATE INDEX standalone_photo_native_id ON standalone_delivery (chat_id, web_photo_native_id_hash)
  WHERE web_photo_native_id_hash IS NOT NULL;

-- The previous core clears quote_hash at window expiry and on its forget barrier.
CREATE TRIGGER ordinary_quote_identity_scrub AFTER UPDATE OF quote_hash ON web_photo_ingress
WHEN NEW.quote_hash IS NULL AND NEW.quote_identity_hash IS NOT NULL
BEGIN
  UPDATE web_photo_ingress SET quote_identity_hash=NULL WHERE chat_id=NEW.chat_id AND inbound_mid=NEW.inbound_mid;
END;

-- A rolled-back core still advances these barriers. Never leave quoted copies or receipt IDs behind.
CREATE TRIGGER ordinary_text_receipt_forget_insert AFTER INSERT ON memory_cursor
WHEN NEW.forget_epoch > 0
BEGIN
  DELETE FROM ordinary_text_receipt WHERE chat_id=NEW.chat_id;
  UPDATE web_photo_ingress SET selected_clarification_origin_hash=NULL
    WHERE chat_id=NEW.chat_id AND selected_clarification_origin_hash IS NOT NULL;
END;

CREATE TRIGGER ordinary_text_receipt_forget_update AFTER UPDATE OF forget_epoch ON memory_cursor
WHEN NEW.forget_epoch <> OLD.forget_epoch
BEGIN
  DELETE FROM ordinary_text_receipt WHERE chat_id=NEW.chat_id;
  UPDATE web_photo_ingress SET selected_clarification_origin_hash=NULL
    WHERE chat_id=NEW.chat_id AND selected_clarification_origin_hash IS NOT NULL;
END;

CREATE TRIGGER ordinary_text_receipt_clear_quote AFTER DELETE ON ordinary_text_receipt
BEGIN
  UPDATE web_photo_ingress SET ordinary_receipt_eligible=0 WHERE chat_id=OLD.chat_id AND inbound_mid=OLD.inbound_mid;
  UPDATE session_message SET quote=NULL WHERE chat_id=OLD.chat_id AND quote_mid=OLD.native_mid AND quote_of_aira=1;
  -- An old acknowledgement may have created a conflicting owned alias. Never let deleting the
  -- ordinary receipt make that alias authoritative again; keep its terminal transport digest.
  DELETE FROM assistant_native_quote WHERE chat_id=OLD.chat_id AND native_mid=OLD.native_mid;
END;

-- An older core can acknowledge owned text without knowing the ordinary receipt ledger.
-- Preserve its transport acknowledgement but never establish the conflicting native alias.
CREATE TRIGGER ordinary_text_receipt_old_claim_collision AFTER INSERT ON assistant_native_quote
WHEN EXISTS (SELECT 1 FROM ordinary_text_receipt WHERE chat_id=NEW.chat_id AND native_mid=NEW.native_mid)
BEGIN
  UPDATE ordinary_text_receipt SET conflicted=1 WHERE chat_id=NEW.chat_id AND native_mid=NEW.native_mid;
  UPDATE web_photo_ingress SET ordinary_receipt_eligible=0 WHERE (chat_id,inbound_mid) IN (
    SELECT chat_id,inbound_mid FROM ordinary_text_receipt WHERE chat_id=NEW.chat_id AND native_mid=NEW.native_mid
  );
  DELETE FROM assistant_native_quote WHERE chat_id=NEW.chat_id AND native_mid=NEW.native_mid;
END;

-- A single-bubble older acknowledgement also tries to name the assistant source row.
-- Only a surviving mapping may establish that alias.
CREATE TRIGGER assistant_quote_requires_mapping BEFORE UPDATE OF mid ON session_message
WHEN NEW.role='assistant' AND NEW.mid IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM assistant_native_quote WHERE chat_id=NEW.chat_id AND native_mid=NEW.mid AND session_message_id=NEW.id
)
BEGIN
  SELECT RAISE(IGNORE);
END;

-- A legacy pruner cannot express its current window cutoff in receipt evidence. Both delayed
-- source rows can survive a shortened window while the earlier ingress is already expired.
-- Its successful retention job has no ordinary_text_receipt count, so conservatively clear
-- all ordinary receipts and existing pass eligibility. A new core records the count, including
-- zero, and performs precise pruning. Only fresh pass events can establish identity after rollback.
CREATE TRIGGER ordinary_text_receipt_retention AFTER INSERT ON job_run
WHEN NEW.kind = 'retention' AND NEW.outcome = 'ok'
  AND json_type(NEW.counts, '$.ordinary_text_receipt') IS NOT 'integer'
BEGIN
  DELETE FROM ordinary_text_receipt;
  UPDATE web_photo_ingress SET ordinary_receipt_eligible=0 WHERE ordinary_receipt_eligible=1;
END;

-- The existing old-core owned draft scrub is also the selected-grant retention barrier.
CREATE TRIGGER selected_clarification_origin_scrub AFTER UPDATE OF subject_evidence ON web_photo_ingress
WHEN NEW.disposition='owned' AND NEW.cancelled_at IS NOT NULL
  AND NEW.subject IS NULL AND NEW.depiction IS NULL AND NEW.subject_evidence IS NULL
  AND NEW.selected_clarification_origin_hash IS NOT NULL
BEGIN
  UPDATE web_photo_ingress SET selected_clarification_origin_hash=NULL
    WHERE chat_id=NEW.chat_id AND inbound_mid=NEW.inbound_mid;
END;
