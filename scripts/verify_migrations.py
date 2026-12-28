#!/usr/bin/env python3
"""
Offline migration verifier (no npm needed). Mimics src/main/db/index.ts:
  - registers ulid()/hlc_now()/current_company()/current_branch()/current_terminal()/sync_applying()
  - runs migrations in filename order; files whose first line is "-- @migrate:rebuild" run with
    foreign_keys=OFF and must leave PRAGMA foreign_key_check empty.
Usage: python3 scripts/verify_migrations.py [--upto 007] [--plugins factory,restaurant] [--keep out.db]
This is a SYNTAX/SCHEMA smoke test only. The vitest suites remain the source of truth once `npm install` is possible.
"""
import os, re, sys, time, sqlite3, secrets

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MIG = os.path.join(ROOT, "migrations")
_ALPHA = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def ulid():
    t = int(time.time() * 1000)
    ts = ""
    for _ in range(10):
        ts = _ALPHA[t % 32] + ts
        t //= 32
    return ts + "".join(secrets.choice(_ALPHA) for _ in range(16))


class Scope:
    company = None
    branch = None
    terminal = None


def connect(path=":memory:"):
    db = sqlite3.connect(path, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    db.execute("CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    n = [0]

    def hlc_now():
        n[0] += 1
        return f"{int(time.time()*1000):013d}-{n[0]:06d}-verify"

    db.create_function("ulid", 0, ulid)
    db.create_function("hlc_now", 0, hlc_now)
    db.create_function("current_company", 0, lambda: Scope.company)
    db.create_function("current_branch", 0, lambda: Scope.branch)
    db.create_function("current_terminal", 0, lambda: Scope.terminal)
    db.create_function("sync_applying", 0, lambda: 0)
    return db


def run_plugin_migrations(db, plugin_id):
    """Mimics PluginRuntime: applies migrations/plugins/<id>/*.sql once each, tracked in plugin_migrations."""
    d = os.path.join(MIG, "plugins", plugin_id)
    done = {r[0] for r in db.execute("SELECT name FROM plugin_migrations WHERE plugin_id=?", (plugin_id,))}
    applied = []
    for f in sorted(x for x in os.listdir(d) if x.endswith(".sql")):
        if f in done:
            continue
        sql = open(os.path.join(d, f), encoding="utf8").read()
        try:
            db.executescript("BEGIN;\n" + sql)
            db.execute("INSERT INTO plugin_migrations(plugin_id,name) VALUES (?,?)", (plugin_id, f))
            db.execute("COMMIT")
        except Exception:
            if db.in_transaction:
                db.execute("ROLLBACK")
            raise
        applied.append(f"{plugin_id}/{f}")
    return applied


def run_migrations(db, upto=None, plugins=()):
    db.execute("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))")
    done = {r[0] for r in db.execute("SELECT name FROM schema_migrations")}
    applied = []
    for f in sorted(x for x in os.listdir(MIG) if x.endswith(".sql")):
        if upto and f.split("_", 1)[0] > upto:
            break
        if f in done:
            continue
        sql = open(os.path.join(MIG, f), encoding="utf8").read()
        rebuild = bool(re.match(r"--\s*@migrate:rebuild", sql.split("\n", 1)[0]))
        if rebuild:
            db.execute("PRAGMA foreign_keys = OFF")
        try:
            # executescript() runs multi-statement files (several statements per line, trigger bodies); the explicit BEGIN
            # keeps everything in one transaction so foreign_key_check can run before COMMIT, exactly like the TS runner.
            try:
                db.executescript("BEGIN;\n" + sql)
                if rebuild:
                    bad = db.execute("PRAGMA foreign_key_check").fetchall()
                    if bad:
                        raise RuntimeError(f"{f}: {len(bad)} dangling FK(s): {[tuple(b) for b in bad[:3]]}")
                db.execute("INSERT INTO schema_migrations(name) VALUES (?)", (f,))
                db.execute("COMMIT")
            except Exception:
                if db.in_transaction:
                    db.execute("ROLLBACK")
                raise
        finally:
            if rebuild:
                db.execute("PRAGMA foreign_keys = ON")
        applied.append(f)
    for pid in plugins:
        applied += run_plugin_migrations(db, pid)
    return applied


def bind_first_scope(db):
    """After 006 there is exactly one company/branch/terminal; point current_*() at them like a logged-in session would."""
    c = db.execute("SELECT id FROM companies ORDER BY code LIMIT 1").fetchone()
    if not c:
        return
    Scope.company = c[0]
    Scope.branch = db.execute("SELECT id FROM branches WHERE company_id=? ORDER BY code LIMIT 1", (c[0],)).fetchone()[0]
    Scope.terminal = db.execute("SELECT id FROM terminals WHERE company_id=? ORDER BY code LIMIT 1", (c[0],)).fetchone()[0]


if __name__ == "__main__":
    upto = None
    keep = None
    a = sys.argv[1:]
    if "--upto" in a:
        upto = a[a.index("--upto") + 1]
    if "--keep" in a:
        keep = a[a.index("--keep") + 1]
        if os.path.exists(keep):
            os.remove(keep)
    db = connect(keep or ":memory:")
    plugins = a[a.index("--plugins") + 1].split(",") if "--plugins" in a else ()
    applied = run_migrations(db, upto, plugins)
    print("applied:", ", ".join(applied))
    tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
    trig = db.execute("SELECT count(*) FROM sqlite_master WHERE type='trigger'").fetchone()[0]
    print(f"{len(tables)} tables, {trig} triggers")
    print("fk_check:", db.execute("PRAGMA foreign_key_check").fetchall())
    print("integrity:", db.execute("PRAGMA integrity_check").fetchone()[0])
