import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { whileApplying, getClock, type DB } from '../db';
import { Hlc } from '../sync/hlc';
import { LedgerError, bad } from './errors';

/**
 * Offline-first sync. The ledger NEVER waits on this module: every accounting write commits locally first; SQL triggers
 * (migration 006) drop a row in `sync_outbox`, and this service serialises + ships it whenever a transport is available.
 *
 *  offline_only   (default) nothing leaves the machine. Outbox still fills, so enabling a mode later loses nothing.
 *  local_lan_peer terminals/branches exchange envelopes with no internet: signed+encrypted HTTP on the LAN, or a file/USB bundle.
 *  optional_cloud pluggable CloudAdapter; failures only back off + retry — they never throw into accounting code paths.
 */
export type SyncMode = 'offline_only' | 'local_lan_peer' | 'optional_cloud';

export interface Envelope {
  key: string; company: string; branch: string | null; entity: string; entityId: string;
  op: 'upsert' | 'void'; hlc: string; origin: string; payload: unknown;
}
export interface CloudAdapter {
  push(batch: Envelope[]): Promise<{ ackedKeys: string[] }>;
  pull(sinceHlc: string): Promise<{ envelopes: Envelope[]; cursor: string }>;
}

// ── wire model: transactional rows keep their ULID; integer FKs to master data travel as uid ──────────────────────────
interface Spec { table: string; id: 'id' | 'uid'; refs?: Record<string, string>; child?: { table: string; fk: string; refs?: Record<string, string> }; master?: boolean }
const MASTER_REFS: Record<string, string> = { parent_id: 'self' };
export const SPECS: Record<string, Spec> = {
  company:      { table: 'companies', id: 'id', master: true },
  branch:       { table: 'branches', id: 'id', master: true },
  terminal:     { table: 'terminals', id: 'id', master: true },
  fiscal_year:  { table: 'fiscal_years', id: 'uid', master: true },
  account:      { table: 'accounts', id: 'uid', master: true, refs: MASTER_REFS },
  cost_center:  { table: 'cost_centers', id: 'uid', master: true, refs: { ...MASTER_REFS, branch_id: '-' } },
  contact:      { table: 'contacts', id: 'uid', master: true },
  item:         { table: 'items', id: 'uid', master: true, refs: { revenue_account_id: 'accounts', expense_account_id: 'accounts' } },
  warehouse:    { table: 'warehouses', id: 'uid', master: true },
  journal_entry:{ table: 'journal_entries', id: 'id', refs: { fiscal_year_id: 'fiscal_years' }, child: { table: 'journal_lines', fk: 'entry_id', refs: { account_id: 'accounts', cost_center_id: 'cost_centers' } } },
  invoice:      { table: 'invoices', id: 'id', refs: { contact_id: 'contacts' }, child: { table: 'invoice_lines', fk: 'invoice_id', refs: { item_id: 'items', account_id: 'accounts', warehouse_id: 'warehouses' } } },
  payment:      { table: 'payments', id: 'id', refs: { contact_id: 'contacts', account_id: 'accounts' } },
  payment_allocation: { table: 'payment_allocations', id: 'id' },
  stock_move:   { table: 'stock_moves', id: 'id', refs: { item_id: 'items', warehouse_id: 'warehouses' } },
  commercial_document: { table: 'commercial_documents', id: 'id', refs: { contact_id: 'contacts' }, child: { table: 'commercial_document_lines', fk: 'document_id', refs: { item_id: 'items', account_id: 'accounts', warehouse_id: 'warehouses' } } }
};
const LOCAL_ONLY = new Set(['hlc']);   // columns never copied verbatim (receiver keeps the sender's hlc via payload.__hlc)
/** Per-table columns that hold a DEVICE-LOCAL integer id (008 added these to branches): copying them verbatim breaks the receiver's foreign keys, so each device keeps its own. */
const LOCAL_COLS: Record<string, ReadonlySet<string>> = { branches: new Set(['warehouse_id', 'cost_center_id']) };
const q = (s: string) => `"${s.replace(/"/g, '')}"`;

export class Deferred extends Error {}       // dependency not here yet (e.g. master row arrives later) → retry next round
export class Quarantine extends Error {}     // cannot apply safely (closed period, negative stock…) → human review

export class SyncService {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private lan: http.Server | null = null;
  constructor(
    private db: DB,
    private opts: {
      deviceId: string;
      clock?: Hlc;                                    // defaults to the process-wide clock
      cloud?: () => CloudAdapter | null;              // factory so the URL/token can change without restart
      isOnline?: () => boolean;                       // Electron `net.isOnline` — injected to keep this file Electron-free
      peerSecret?: (deviceId: string) => string | null; // from Electron safeStorage
      /** Seeded tables of installed plugins that enrollFresh must also clear (children first). */
      extraResetTables?: () => string[];
      now?: () => number;
    }
  ) {}

  // ───────────── mode ─────────────
  mode(): SyncMode {
    const v = (this.db.prepare(`SELECT value FROM settings WHERE key='sync_mode'`).get() as { value: string } | undefined)?.value;
    return v === 'local_lan_peer' || v === 'optional_cloud' ? v : 'offline_only';
  }
  setMode(m: SyncMode): void {
    if (!['offline_only', 'local_lan_peer', 'optional_cloud'].includes(m)) throw bad('Unknown sync mode');
    this.db.prepare(`INSERT INTO settings(key,value) VALUES('sync_mode',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(m);
    if (m === 'offline_only') this.stop(); else this.start();
  }

  // ───────────── capture → pending (serialise) ─────────────
  /** Cheap; call after IPC mutations and on a timer. Turns trigger-captured rows into self-contained envelopes. */
  materialize(limit = 500): number {
    const rows = this.db.prepare(`SELECT id, entity, entity_id, op FROM sync_outbox WHERE state='capture' ORDER BY hlc LIMIT ?`).all(limit) as { id: string; entity: string; entity_id: string; op: string }[];
    const upd = this.db.prepare(`UPDATE sync_outbox SET payload=?, state='pending' WHERE id=?`);
    for (const r of rows) {
      const payload = this.serialize(r.entity, r.entity_id, r.op);
      if (payload === null) this.db.prepare(`UPDATE sync_outbox SET state='dead', last_error='row vanished' WHERE id=?`).run(r.id);
      else upd.run(JSON.stringify(payload), r.id);
    }
    return rows.length;
  }

  private uidOf(table: string, id: unknown): string | null {
    if (id == null) return null;
    return (this.db.prepare(`SELECT uid FROM ${q(table)} WHERE id = ?`).get(id) as { uid: string } | undefined)?.uid ?? null;
  }
  private localId(table: string, uid: unknown): number | null {
    if (uid == null) return null;
    const r = this.db.prepare(`SELECT id FROM ${q(table)} WHERE uid = ?`).get(uid) as { id: number } | undefined;
    if (!r) throw new Deferred(`${table} ${String(uid)} not synced yet`);
    return r.id;
  }
  private mapRefsOut(row: Record<string, unknown>, refs: Record<string, string> | undefined, self: string) {
    for (const [col, tbl] of Object.entries(refs ?? {})) {
      if (tbl === '-') continue;                 // branch_id is already a ULID
      row[col] = this.uidOf(tbl === 'self' ? self : tbl, row[col]);
    }
  }
  private serialize(entity: string, id: string, op: string): unknown | null {
    const s = SPECS[entity]; if (!s) throw bad(`Unknown sync entity ${entity}`);
    const row = this.db.prepare(`SELECT * FROM ${q(s.table)} WHERE ${s.id} = ?`).get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (s.master && s.id === 'uid') delete row.id;   // local integer id is meaningless elsewhere
    this.mapRefsOut(row, s.refs, s.table);
    if (op === 'void') {                          // a void is just a state transition on an immutable document
      return { __hlc: row.hlc, status: 'void' };
    }
    const out: Record<string, unknown> = { ...row, __hlc: row.hlc };
    if (s.child) {
      const lines = this.db.prepare(`SELECT * FROM ${q(s.child.table)} WHERE ${s.child.fk} = ? ORDER BY line_no`).all(id) as Record<string, unknown>[];
      for (const l of lines) { delete l.id; this.mapRefsOut(l, s.child.refs, s.child.table); }
      out.lines = lines;
    }
    return out;
  }
  private toEnvelope(r: { idempotency_key: string; company_id: string; branch_id: string | null; entity: string; entity_id: string; op: 'upsert' | 'void'; hlc: string; payload: string }): Envelope {
    return { key: r.idempotency_key, company: r.company_id, branch: r.branch_id, entity: r.entity, entityId: r.entity_id, op: r.op, hlc: r.hlc, origin: this.opts.deviceId, payload: JSON.parse(r.payload) };
  }

  // ───────────── outbox access ─────────────
  pending(limit = 200, afterHlc = ''): Envelope[] {
    this.materialize();
    return (this.db.prepare(`SELECT * FROM sync_outbox WHERE state='pending' AND hlc > ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY hlc LIMIT ?`)
      .all(afterHlc, new Date(this.now()).toISOString(), limit) as never[]).map((r) => this.toEnvelope(r));
  }
  ack(keys: string[]): void {
    const st = this.db.prepare(`UPDATE sync_outbox SET state='acked', acked_at=? WHERE idempotency_key=?`);
    this.db.transaction(() => { for (const k of keys) st.run(new Date(this.now()).toISOString(), k); })();
  }
  fail(keys: string[], err: string): void {
    const st = this.db.prepare(`UPDATE sync_outbox SET attempts=attempts+1, last_error=?, next_attempt_at=?, state=CASE WHEN attempts+1 >= 12 THEN 'dead' ELSE state END WHERE idempotency_key=?`);
    for (const k of keys) {
      const n = (this.db.prepare(`SELECT attempts FROM sync_outbox WHERE idempotency_key=?`).get(k) as { attempts: number } | undefined)?.attempts ?? 0;
      st.run(err.slice(0, 300), new Date(this.now() + Math.min(3600_000, 2000 * 2 ** n)).toISOString(), k);   // exp. backoff, cap 1 h
    }
  }
  /** Retention: acked rows older than `days` are deleted (the ledger itself is the source of truth). */
  purge(days = 30): number {
    return this.db.prepare(`DELETE FROM sync_outbox WHERE state='acked' AND acked_at < ?`).run(new Date(this.now() - days * 86400_000).toISOString()).changes;
  }
  /** Enable-sync-later helper: queue every already-posted document + master row once. Idempotent (keys are unique). */
  backfill(companyId: string): number {
    let n = 0;
    const ins = this.db.prepare(`INSERT OR IGNORE INTO sync_outbox(idempotency_key, company_id, branch_id, entity, entity_id, op, hlc) VALUES (?,?,?,?,?, 'upsert', hlc_now())`);
    this.db.transaction(() => {
      const add = (entity: string, sql: string, ev: string) => { for (const r of this.db.prepare(sql).all(companyId) as { id: string; branch_id: string | null }[]) n += ins.run(`${companyId}:${entity}:${r.id}:${ev}`, companyId, r.branch_id, entity, r.id).changes; };
      add('company', `SELECT id, NULL AS branch_id FROM companies WHERE id = ?`, 'backfill');
      add('branch', `SELECT id, id AS branch_id FROM branches WHERE company_id = ?`, 'backfill');
      add('terminal', `SELECT id, branch_id FROM terminals WHERE company_id = ?`, 'backfill');
      for (const [e, t] of [['fiscal_year', 'fiscal_years'], ['account', 'accounts'], ['cost_center', 'cost_centers'], ['contact', 'contacts'], ['item', 'items'], ['warehouse', 'warehouses']] as const)
        add(e, `SELECT uid AS id, ${t === 'accounts' || t === 'contacts' || t === 'items' || t === 'fiscal_years' ? 'NULL' : 'branch_id'} AS branch_id FROM ${t} WHERE company_id = ?`, 'backfill');
      add('journal_entry', `SELECT id, branch_id FROM journal_entries WHERE company_id = ? AND status='posted' ORDER BY id`, 'posted');
      add('invoice', `SELECT id, branch_id FROM invoices WHERE company_id = ? AND status IN ('issued','void') ORDER BY id`, 'issued');
      add('payment', `SELECT id, branch_id FROM payments WHERE company_id = ? ORDER BY id`, 'posted');
      add('payment_allocation', `SELECT id, branch_id FROM payment_allocations WHERE company_id = ? ORDER BY id`, 'posted');
      add('stock_move', `SELECT id, branch_id FROM stock_moves WHERE company_id = ? ORDER BY id`, 'posted');
    })();
    return n;
  }

  /** New terminal joining an existing company: discards the empty seed company created by migration 006 so the imported one wins. */
  enrollFresh(): void {
    if (this.db.prepare(`SELECT 1 FROM journal_entries LIMIT 1`).get() || this.db.prepare(`SELECT 1 FROM invoices LIMIT 1`).get()) throw new LedgerError('LEDGER_BAD_STATE', 'This device already has accounting data — it cannot enrol into another company');
    this.db.transaction(() => {
      this.db.pragma('defer_foreign_keys = ON');
      for (const t of ['user_access', 'company_settings', 'sync_outbox', 'stock_levels', 'item_stock', 'items', 'warehouses', 'contacts', 'cost_centers', 'fiscal_years', 'sequences',
        ...this.opts.extraResetTables?.() ?? [],   // seeded plugin tables (e.g. restaurant master data: not in SPECS yet, so not synced)
        'accounts', 'terminals', 'branches', 'companies'])
        this.db.prepare(`DELETE FROM ${t}`).run();
    })();
  }

  // ───────────── apply (receiver side) ─────────────
  /** Idempotent: replays of the same key are no-ops. Never throws for one bad envelope — each gets a recorded outcome. */
  applyBatch(envs: Envelope[]): { applied: number; duplicate: number; deferred: number; quarantined: number } {
    const out = { applied: 0, duplicate: 0, deferred: 0, quarantined: 0 };
    const waiting: Envelope[] = [];
    const clock = this.opts.clock ?? getClock();
    const sorted = [...envs].sort((a, b) => (a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : 0));
    for (const env of sorted) {
      if (env.origin === this.opts.deviceId) { out.duplicate++; continue; }
      const seen = this.db.prepare(`SELECT result FROM sync_inbox WHERE idempotency_key=?`).get(env.key) as { result: string } | undefined;
      if (seen && seen.result !== 'deferred') { out.duplicate++; continue; }
      let result: 'applied' | 'deferred' | 'quarantined' = 'applied', err: string | null = null;
      try {
        clock?.observe(env.hlc);
        this.db.transaction(() => whileApplying(() => this.applyOne(env)))();
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        result = e instanceof Deferred ? 'deferred' : 'quarantined'; err = m;
        if (!(e instanceof Deferred) && !(e instanceof Quarantine) && !/LEDGER_|constraint/i.test(m)) result = 'quarantined';
      }
      this.db.prepare(`INSERT INTO sync_inbox(idempotency_key, origin_device, hlc, result, entity, payload, error) VALUES (?,?,?,?,?,?,?)
                       ON CONFLICT(idempotency_key) DO UPDATE SET result=excluded.result, error=excluded.error, applied_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`)
        .run(env.key, env.origin, env.hlc, result, env.entity, result === 'applied' ? null : JSON.stringify(env), err);
      out[result === 'applied' ? 'applied' : result]++;
      if (result === 'deferred') waiting.push(env);
    }
    // dependencies may have arrived later in the same batch (clock skew between devices) → one more pass while progress is made
    if (waiting.length && out.applied > 0 && waiting.length < envs.length) {
      const again = this.applyBatch(waiting);
      out.deferred -= waiting.length - again.deferred; out.applied += again.applied; out.quarantined += again.quarantined;
    }
    return out;
  }
  /** Re-run deferred envelopes (their dependency may have arrived in a later batch). */
  retryDeferred(): ReturnType<SyncService['applyBatch']> {
    const rows = this.db.prepare(`SELECT payload FROM sync_inbox WHERE result='deferred' AND payload IS NOT NULL`).all() as { payload: string }[];
    return this.applyBatch(rows.map((r) => JSON.parse(r.payload) as Envelope));
  }
  quarantined() { return this.db.prepare(`SELECT idempotency_key, entity, error, applied_at FROM sync_inbox WHERE result='quarantined' ORDER BY applied_at`).all(); }

  private applyOne(env: Envelope): void {
    const s = SPECS[env.entity]; if (!s) throw new Quarantine(`unknown entity ${env.entity}`);
    const company = this.db.prepare(`SELECT 1 FROM companies WHERE id=?`).get(env.company);
    if (!company && env.entity !== 'company') throw new Deferred(`company ${env.company} is not set up on this device (yet)`);
    const p = env.payload as Record<string, any>;
    if (env.op === 'void') {
      this.db.prepare(`UPDATE ${q(s.table)} SET status='void' WHERE id=? AND status <> 'void'`).run(env.entityId); return;
    }
    if (s.master) return this.applyMaster(env, s, p);
    if (this.db.prepare(`SELECT 1 FROM ${q(s.table)} WHERE id=?`).get(env.entityId)) return;      // immutable: already here
    const row: Record<string, unknown> = { ...p };
    for (const [col, tbl] of Object.entries(s.refs ?? {})) if (tbl !== '-' && tbl !== 'self') {
      row[col] = tbl === 'fiscal_years' ? this.fiscalYearFor(env.company, p.entry_date) : this.localId(tbl, p[col]);
    }
    const finalStatus = env.entity === 'journal_entry' ? 'posted' : env.entity === 'invoice' ? 'issued' : null;
    if (finalStatus) row.status = 'draft';                  // lines go in while draft; then the real gate triggers run on promotion
    this.insertRow(s.table, row);
    for (const l of (p.lines ?? []) as Record<string, any>[]) {
      const lr: Record<string, unknown> = { ...l, [s.child!.fk]: env.entityId };
      for (const [col, tbl] of Object.entries(s.child!.refs ?? {})) lr[col] = this.localIdOrNull(tbl, l[col]);
      this.insertRow(s.child!.table, lr);
    }
    if (finalStatus) {
      const sets = env.entity === 'journal_entry' ? `status='posted', posted_at=?` : `status='issued', issued_at=?`;
      this.db.prepare(`UPDATE ${q(s.table)} SET ${sets} WHERE id=?`).run(env.entity === 'journal_entry' ? p.posted_at : p.issued_at, env.entityId);
    }
    if (env.entity === 'stock_move') this.applyStock(p);
  }
  private localIdOrNull(tbl: string, uid: unknown) { return uid == null ? null : this.localId(tbl, uid); }
  private fiscalYearFor(company: string, date: string): number {
    const r = this.db.prepare(`SELECT id, status FROM fiscal_years WHERE company_id=? AND ? BETWEEN start_date AND end_date`).get(company, date) as { id: number; status: string } | undefined;
    if (!r) throw new Quarantine(`no fiscal year covers ${date} — create it, then retry`);
    if (r.status !== 'open') throw new Quarantine(`fiscal year for ${date} is closed locally — needs an accountant's decision`);
    return r.id;
  }
  private insertCols(table: string, p: Record<string, any>, s: Spec): string[] {
    const have = new Set((this.db.prepare(`PRAGMA table_info(${q(table)})`).all() as { name: string }[]).map((c) => c.name));
    return Object.keys(p).filter((k) => have.has(k) && !LOCAL_ONLY.has(k) && !LOCAL_COLS[table]?.has(k) && k !== 'lines' && !(s.master && s.id === 'uid' && k === 'id'));
  }
  private insertRow(table: string, row: Record<string, unknown>): void {
    const have = new Set((this.db.prepare(`PRAGMA table_info(${q(table)})`).all() as { name: string }[]).map((c) => c.name));
    const cols = Object.keys(row).filter((c) => have.has(c) && !LOCAL_ONLY.has(c) && !LOCAL_COLS[table]?.has(c) && row[c] !== undefined);
    this.db.prepare(`INSERT INTO ${q(table)} (${cols.map(q).join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c] as never));
  }
  /** Master data: whole-row last-writer-wins by HLC; the losing version is kept in the inbox for audit. */
  private applyMaster(env: Envelope, s: Spec, p: Record<string, any>): void {
    const cur = this.db.prepare(`SELECT ${s.id} AS k, hlc FROM ${q(s.table)} WHERE ${s.id}=?`).get(env.entityId) as { k: number | string; hlc: string } | undefined;
    if (cur && cur.hlc >= p.__hlc) return;                                   // local copy is newer → remote loses (kept in sync_inbox)
    const row: Record<string, any> = { ...p };
    for (const [col, tbl] of Object.entries(s.refs ?? {})) if (tbl !== '-') row[col] = this.localIdOrNull(tbl === 'self' ? s.table : tbl, p[col]);
    row.hlc = p.__hlc;
    const cols = this.insertCols(s.table, row, s).filter((c) => c !== s.id);
    if (cur) this.db.prepare(`UPDATE ${q(s.table)} SET ${cols.map((c) => `${q(c)}=?`).join(',')} WHERE ${s.id}=?`).run(...cols.map((c) => row[c]), cur.k);
    else this.insertRow(s.table, { ...row, [s.id]: env.entityId });
  }
  private applyStock(p: Record<string, any>): void {
    const item = this.localId('items', p.item_id), wh = this.localId('warehouses', p.warehouse_id);
    this.db.prepare(`INSERT INTO stock_levels(item_id,warehouse_id,qty_milli) VALUES (?,?,?) ON CONFLICT(item_id,warehouse_id) DO UPDATE SET qty_milli = qty_milli + excluded.qty_milli`).run(item, wh, 0);
    try {
      this.db.prepare(`UPDATE stock_levels SET qty_milli = qty_milli + ? WHERE item_id=? AND warehouse_id=?`).run(p.qty_milli, item, wh);
      this.db.prepare(`INSERT INTO item_stock(item_id,qty_milli,value_minor) VALUES (?,0,0) ON CONFLICT(item_id) DO NOTHING`).run(item);
      this.db.prepare(`UPDATE item_stock SET qty_milli = qty_milli + ?, value_minor = value_minor + ? WHERE item_id=?`).run(p.qty_milli, p.value_minor, item);
    } catch (e) { throw new Quarantine(`stock would go negative (out-of-order moves): ${(e as Error).message}`); }
  }

  // ───────────── sealed transport format (shared by LAN + file bundles) ─────────────
  static seal(obj: unknown, secret: string): Buffer {
    const salt = randomBytes(16), iv = randomBytes(12), key = scryptSync(secret, salt, 32);
    const c = createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
    return Buffer.concat([Buffer.from('ALS1'), salt, iv, c.getAuthTag(), ct]);
  }
  static open<T>(buf: Buffer, secret: string): T {
    if (buf.subarray(0, 4).toString() !== 'ALS1') throw bad('Not an Arabic Ledger sync bundle');
    const salt = buf.subarray(4, 20), iv = buf.subarray(20, 32), tag = buf.subarray(32, 48), ct = buf.subarray(48);
    const d = createDecipheriv('aes-256-gcm', scryptSync(secret, salt, 32), iv); d.setAuthTag(tag);
    try { return JSON.parse(Buffer.concat([d.update(ct), d.final()]).toString('utf8')) as T; }
    catch { throw new LedgerError('LEDGER_AUTH_FAILED', 'Wrong passphrase or corrupted bundle'); }
  }

  // ───────────── transport 1: file / USB (no network at all) ─────────────
  /** Writes <dir>/<device>-<hlc>.alsync containing everything pending (does NOT ack: the receiver confirms via importAck). */
  exportBundle(dir: string, passphrase: string): { file: string; count: number } {
    const envs = this.pending(10_000);
    fs.mkdirSync(dir, { recursive: true });
    const hl = envs.at(-1)?.hlc ?? (this.opts.clock ?? getClock())!.now();
    const file = path.join(dir, `${this.opts.deviceId}-${hl}.alsync`);
    fs.writeFileSync(file, SyncService.seal({ v: 1, origin: this.opts.deviceId, envelopes: envs }, passphrase));
    return { file, count: envs.length };
  }
  importBundle(file: string, passphrase: string) {
    const b = SyncService.open<{ origin: string; envelopes: Envelope[] }>(fs.readFileSync(file), passphrase);
    const r = this.applyBatch(b.envelopes);
    // file transport is one-way: sender marks acked when it later sees our own bundle's `acks`; until then re-imports are harmless (idempotent)
    return { ...r, origin: b.origin, ackKeys: b.envelopes.map((e) => e.key) };
  }
  acknowledgeFromPeer(keys: string[]): void { this.ack(keys); }

  // ───────────── transport 2: LAN peers (HTTP, HMAC-signed, AES-GCM body, shared pairing secret) ─────────────
  startLanServer(port: number, host = '0.0.0.0'): void {
    if (this.lan) return;
    this.lan = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => { chunks.push(c); if (Buffer.concat(chunks).length > 20_000_000) req.destroy(); });
      req.on('end', () => {
        try {
          const dev = String(req.headers['x-al-device'] ?? ''), ts = Number(req.headers['x-al-ts']), sig = String(req.headers['x-al-sig'] ?? '');
          const secret = this.opts.peerSecret?.(dev);
          if (!secret) { res.writeHead(401).end(); return; }
          const body = Buffer.concat(chunks);
          const expect = createHmac('sha256', secret).update(`${dev}.${ts}.${req.url}.`).update(body).digest('hex');
          const okSig = sig.length === expect.length && timingSafeEqual(Buffer.from(sig), Buffer.from(expect));
          if (!okSig || Math.abs(this.now() - ts) > 5 * 60_000) { res.writeHead(401).end(); return; }
          if (req.method === 'POST' && req.url === '/sync/v1/push') {
            const { envelopes } = SyncService.open<{ envelopes: Envelope[] }>(body, secret);
            const r = this.applyBatch(envelopes);
            res.writeHead(200).end(SyncService.seal({ ackedKeys: envelopes.map((e) => e.key), ...r }, secret));
          } else if (req.method === 'POST' && req.url === '/sync/v1/pull') {
            const { since } = SyncService.open<{ since: string }>(body, secret);
            res.writeHead(200).end(SyncService.seal({ envelopes: this.pending(500, since) }, secret));
          } else res.writeHead(404).end();
        } catch { res.writeHead(400).end(); }
      });
    });
    this.lan.listen(port, host);
  }
  stopLanServer(): void { this.lan?.close(); this.lan = null; }

  private async lanCall<T>(peer: { address: string }, secret: string, route: string, obj: unknown): Promise<T> {
    const body = SyncService.seal(obj, secret), ts = this.now();
    const sig = createHmac('sha256', secret).update(`${this.opts.deviceId}.${ts}.${route}.`).update(body).digest('hex');
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 8000);
    try {
      const r = await fetch(`http://${peer.address}${route}`, { method: 'POST', body: new Uint8Array(body), signal: ctl.signal, headers: { 'x-al-device': this.opts.deviceId, 'x-al-ts': String(ts), 'x-al-sig': sig } });
      if (!r.ok) throw new Error(`peer answered ${r.status}`);
      return SyncService.open<T>(Buffer.from(await r.arrayBuffer()), secret);
    } finally { clearTimeout(t); }
  }
  addPeer(deviceId: string, name: string, kind: 'lan' | 'file' | 'cloud', address?: string): void {
    this.db.prepare(`INSERT INTO sync_peers(device_id,name,kind,address) VALUES (?,?,?,?) ON CONFLICT(device_id) DO UPDATE SET name=excluded.name, address=excluded.address`).run(deviceId, name, kind, address ?? null);
  }
  private async syncLanPeers(): Promise<void> {
    for (const peer of this.db.prepare(`SELECT * FROM sync_peers WHERE kind='lan' AND address IS NOT NULL`).all() as { device_id: string; address: string; last_pulled_hlc: string }[]) {
      const secret = this.opts.peerSecret?.(peer.device_id); if (!secret) continue;
      try {
        const out = this.pending(200);
        if (out.length) { const r = await this.lanCall<{ ackedKeys: string[] }>(peer, secret, '/sync/v1/push', { envelopes: out }); this.ack(r.ackedKeys); }
        const pulled = await this.lanCall<{ envelopes: Envelope[] }>(peer, secret, '/sync/v1/pull', { since: peer.last_pulled_hlc });
        this.applyBatch(pulled.envelopes);
        const last = pulled.envelopes.at(-1)?.hlc;
        this.db.prepare(`UPDATE sync_peers SET last_seen_at=?, last_pulled_hlc=COALESCE(?, last_pulled_hlc) WHERE device_id=?`).run(new Date(this.now()).toISOString(), last ?? null, peer.device_id);
      } catch { /* peer offline — normal. Rows stay 'pending'; next tick retries. */ }
    }
  }

  // ───────────── transport 3: optional cloud ─────────────
  private async syncCloud(): Promise<void> {
    const cloud = this.opts.cloud?.(); if (!cloud) return;
    if (this.opts.isOnline && !this.opts.isOnline()) return;
    const out = this.pending(200);
    try {
      if (out.length) { const r = await cloud.push(out); this.ack(r.ackedKeys); }
      const cur = (this.db.prepare(`SELECT value FROM sync_state WHERE key='cloud_cursor'`).get() as { value: string } | undefined)?.value ?? '';
      const pulled = await cloud.pull(cur);
      this.applyBatch(pulled.envelopes);
      this.db.prepare(`INSERT INTO sync_state(key,value) VALUES('cloud_cursor',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(pulled.cursor);
    } catch (e) { this.fail(out.map((o) => o.key), e instanceof Error ? e.message : String(e)); }
  }

  // ───────────── scheduler (fire-and-forget; accounting never awaits it) ─────────────
  start(intervalMs = 15_000): void {
    if (this.timer || this.mode() === 'offline_only') return;
    if (this.mode() === 'local_lan_peer') { const port = Number((this.db.prepare(`SELECT value FROM settings WHERE key='lan_port'`).get() as { value: string } | undefined)?.value ?? 0); if (port) this.startLanServer(port); }
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; this.stopLanServer(); }
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.materialize(); this.retryDeferred();
      const m = this.mode();
      if (m === 'local_lan_peer') await this.syncLanPeers();
      else if (m === 'optional_cloud') await this.syncCloud();
    } catch { /* never propagate */ } finally { this.busy = false; }
  }
  status() {
    const c = (s: string) => (this.db.prepare(`SELECT COUNT(*) n FROM sync_outbox WHERE state=?`).get(s) as { n: number }).n;
    return { mode: this.mode(), deviceId: this.opts.deviceId, capture: c('capture'), pending: c('pending'), dead: c('dead'),
      quarantined: (this.db.prepare(`SELECT COUNT(*) n FROM sync_inbox WHERE result='quarantined'`).get() as { n: number }).n,
      deferred: (this.db.prepare(`SELECT COUNT(*) n FROM sync_inbox WHERE result='deferred'`).get() as { n: number }).n };
  }
  private now() { return (this.opts.now ?? Date.now)(); }
}
export { Hlc };
