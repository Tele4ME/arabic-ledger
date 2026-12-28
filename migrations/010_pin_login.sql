-- 010_pin_login.sql — quick sign-in with a PIN on shared terminals (roadmap step 0.6).
-- Only low-privilege staff roles may have a PIN (cashier, storekeeper and the roles modules declare, e.g. waiter, kitchen); administrators and
-- accountants always use their password. The PIN is hashed exactly like a password (scrypt, per-user salt) and shares the account lockout.
-- '' = no PIN.
ALTER TABLE users ADD COLUMN pin_hash TEXT NOT NULL DEFAULT '';
