-- 011_license.sql — offline activation (roadmap step 0.7).
-- One row. trial_started: when this database first ran (the trial counts from here). last_seen: the latest moment the application has seen,
-- used to detect a clock set back. license_text: the signed license file, '' = none (trial).
CREATE TABLE license_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  trial_started TEXT,
  last_seen TEXT,
  license_text TEXT NOT NULL DEFAULT ''
);
INSERT INTO license_state(id) VALUES (1);
