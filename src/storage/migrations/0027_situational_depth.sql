-- Situational reply depth and effort recorded per turn (docs/trd/records.md#turn-record).
-- All nullable and defaultless: a NULL means the turn recorded no depth decision for that field.

ALTER TABLE turn ADD COLUMN coverage TEXT;
ALTER TABLE turn ADD COLUMN coverage_source TEXT;
ALTER TABLE turn ADD COLUMN coverage_p REAL;
ALTER TABLE turn ADD COLUMN judge_coverage TEXT;
ALTER TABLE turn ADD COLUMN reasoning TEXT;
ALTER TABLE turn ADD COLUMN reasoning_p REAL;
ALTER TABLE turn ADD COLUMN effort_route TEXT;
ALTER TABLE turn ADD COLUMN effort_source TEXT;
ALTER TABLE turn ADD COLUMN situation TEXT;
ALTER TABLE turn ADD COLUMN situational_applied INTEGER;
ALTER TABLE turn ADD COLUMN format_request TEXT;
ALTER TABLE turn ADD COLUMN format_outcome TEXT;
