-- The kind of the resolved link, and the notice turn an autofetch job led to (docs/trd/records.md).
ALTER TABLE social_lookup ADD COLUMN link_type TEXT;
ALTER TABLE social_turn_lookup ADD COLUMN link_type TEXT;
ALTER TABLE job_run ADD COLUMN turn_id TEXT REFERENCES turn (turn_id) ON DELETE SET NULL;
CREATE INDEX job_run_by_turn ON job_run (turn_id);
