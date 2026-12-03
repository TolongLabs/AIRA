-- Keep ingress intent as the initial audit. All additions are nullable for older readers and writers.
ALTER TABLE web_photo_ingress ADD COLUMN gate_kind TEXT
  CHECK (gate_kind IN ('fast_path', 'candidate', 'clarification_candidate'));
ALTER TABLE web_photo_ingress ADD COLUMN resolution_state TEXT
  CHECK (resolution_state IN ('pending', 'facts_only', 'clarify', 'authorized'));
ALTER TABLE web_photo_ingress ADD COLUMN resolution_plan TEXT
  CHECK (resolution_plan IS NULL OR json_valid(resolution_plan));
ALTER TABLE web_photo_ingress ADD COLUMN resolution_source TEXT
  CHECK (resolution_source IN ('policy', 'model'));
ALTER TABLE web_photo_ingress ADD COLUMN requested_count INTEGER
  CHECK (requested_count BETWEEN 1 AND 3);
ALTER TABLE web_photo_ingress ADD COLUMN continuation_consumed_by TEXT
  CHECK (length(continuation_consumed_by) BETWEEN 1 AND 256);

-- Bounded discovery failure audit; old tool-call writes omit this column.
ALTER TABLE tool_call ADD COLUMN photo_failure_reason TEXT
  CHECK (photo_failure_reason IN (
    'provider_timeout', 'provider_http_error', 'provider_network_error', 'no_eligible_candidates',
    'all_downloads_failed', 'all_decodes_failed', 'budget_exhausted'
  ));
ALTER TABLE tool_call ADD COLUMN photo_provider_diagnostics TEXT
  CHECK (photo_provider_diagnostics IS NULL OR json_valid(photo_provider_diagnostics));

-- An older binary still cancels ingress during forget and window pruning, but
-- does not know the new verbatim plan column. Scrub it in that same transaction.
CREATE TRIGGER web_photo_cancel_scrub_resolution
AFTER UPDATE OF cancelled_at ON web_photo_ingress
WHEN NEW.cancelled_at IS NOT NULL AND NEW.resolution_plan IS NOT NULL
BEGIN
  UPDATE web_photo_ingress SET resolution_plan = NULL
    WHERE chat_id = NEW.chat_id AND inbound_mid = NEW.inbound_mid;
END;
