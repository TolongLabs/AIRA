-- Text identity lives only with the retained assistant row. Transport evidence is separate from the image hash.
ALTER TABLE web_photo_ingress ADD COLUMN quote_hash TEXT
  CHECK (quote_hash IS NULL OR length(quote_hash) = 64);
ALTER TABLE web_photo_ingress ADD COLUMN selected_quote_retry INTEGER NOT NULL DEFAULT 0
  CHECK (selected_quote_retry IN (0,1));

ALTER TABLE standalone_delivery ADD COLUMN text_claim_hash TEXT
  CHECK (text_claim_hash IS NULL OR (kind = 'text' AND length(text_claim_hash) = 64));
ALTER TABLE standalone_delivery ADD COLUMN text_ack_hash TEXT
  CHECK (text_ack_hash IS NULL OR (kind = 'text' AND length(text_ack_hash) = 64));
ALTER TABLE standalone_delivery ADD COLUMN text_quote_source_id INTEGER REFERENCES session_message (id) ON DELETE SET NULL;
CREATE INDEX standalone_delivery_text_source ON standalone_delivery (text_quote_source_id) WHERE text_quote_source_id IS NOT NULL;

CREATE TABLE assistant_native_quote (
  chat_id TEXT NOT NULL,
  native_mid TEXT NOT NULL,
  session_message_id INTEGER NOT NULL REFERENCES session_message (id) ON DELETE CASCADE,
  delivery_id TEXT NOT NULL REFERENCES standalone_delivery (delivery_id) ON DELETE CASCADE,
  bubble_index INTEGER NOT NULL CHECK (bubble_index BETWEEN 0 AND 31),
  text_sha256 TEXT NOT NULL CHECK (length(text_sha256) = 64),
  forget_epoch INTEGER NOT NULL,
  PRIMARY KEY (chat_id, native_mid),
  UNIQUE (delivery_id, bubble_index)
) STRICT;
CREATE INDEX assistant_native_quote_source ON assistant_native_quote (session_message_id);

-- A single native bubble may also name the original assistant row. Never leave that alias behind.
CREATE TRIGGER assistant_native_quote_clear_mid AFTER DELETE ON assistant_native_quote
BEGIN
  UPDATE session_message SET mid = NULL WHERE id = OLD.session_message_id AND role = 'assistant' AND mid = OLD.native_mid;
  UPDATE session_message SET quote = NULL WHERE chat_id = OLD.chat_id AND quote_mid = OLD.native_mid;
END;

-- The existing forget barrier is also written by older binaries after a rollback.
CREATE TRIGGER assistant_native_quote_forget_insert AFTER INSERT ON memory_cursor
WHEN NEW.forget_epoch > 0
BEGIN
  DELETE FROM assistant_native_quote WHERE chat_id = NEW.chat_id;
  UPDATE web_photo_ingress SET quote_hash = NULL WHERE chat_id = NEW.chat_id AND quote_hash IS NOT NULL;
  UPDATE standalone_delivery SET text_quote_source_id = NULL WHERE chat_id = NEW.chat_id AND text_quote_source_id IS NOT NULL;
END;

CREATE TRIGGER assistant_native_quote_forget_update AFTER UPDATE OF forget_epoch ON memory_cursor
WHEN NEW.forget_epoch <> OLD.forget_epoch
BEGIN
  DELETE FROM assistant_native_quote WHERE chat_id = NEW.chat_id;
  UPDATE web_photo_ingress SET quote_hash = NULL WHERE chat_id = NEW.chat_id AND quote_hash IS NOT NULL;
  UPDATE standalone_delivery SET text_quote_source_id = NULL WHERE chat_id = NEW.chat_id AND text_quote_source_id IS NOT NULL;
END;

-- cf09ec6 prunes owned ingress drafts even when it preserves the newest assistant window row.
-- Match the full draft scrub, not an ordinary pending-photo cancellation. SQLite fires this
-- even when an already-cancelled ingress has no remaining subject evidence to change.
CREATE TRIGGER assistant_native_quote_ingress_scrub AFTER UPDATE OF subject_evidence ON web_photo_ingress
WHEN NEW.disposition = 'owned' AND NEW.cancelled_at IS NOT NULL
  AND NEW.subject IS NULL AND NEW.depiction IS NULL AND NEW.subject_evidence IS NULL
BEGIN
  DELETE FROM assistant_native_quote WHERE delivery_id IN (
    SELECT delivery_id FROM standalone_delivery WHERE chat_id = NEW.chat_id
      AND inbound_mid = NEW.inbound_mid AND route_id = NEW.route_id AND kind = 'text');
  UPDATE standalone_delivery SET text_quote_source_id = NULL WHERE chat_id = NEW.chat_id
    AND inbound_mid = NEW.inbound_mid AND route_id = NEW.route_id AND kind = 'text'
    AND text_quote_source_id IS NOT NULL;
END;
