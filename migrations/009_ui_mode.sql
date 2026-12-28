-- 009_ui_mode.sql — per-user "simple / advanced" interface mode (roadmap step 0.5).
-- '' = no choice made yet: the application picks by role (administrators and accountants → advanced, everyone else → simple).
ALTER TABLE users ADD COLUMN ui_mode TEXT NOT NULL DEFAULT '' CHECK (ui_mode IN ('', 'simple', 'advanced'));
