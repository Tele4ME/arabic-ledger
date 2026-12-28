import { createHash } from 'node:crypto';
import type { DB } from '../db';

const GENESIS = '0'.repeat(64);

interface AuditRow {
  id: number; ts: string; actor: string; action: string; entity: string;
  entity_id: string; payload: string; prev_hash: string; hash: string;
}

function digest(r: Omit<AuditRow, 'id' | 'hash'>): string {
  return createHash('sha256')
    .update(JSON.stringify([r.prev_hash, r.ts, r.actor, r.action, r.entity, r.entity_id, r.payload]))
    .digest('hex');
}

/** Append-only, hash-chained audit trail. Each row commits to the one before it. */
export class AuditService {
  constructor(private db: DB) {}

  append(actor: string, action: string, entity: string, entityId: string | number, payload: unknown = {}): void {
    const prev = this.db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get() as
      | { hash: string } | undefined;
    const row = {
      ts: new Date().toISOString(), actor, action, entity,
      entity_id: String(entityId), payload: JSON.stringify(payload),
      prev_hash: prev?.hash ?? GENESIS
    };
    this.db.prepare(
      `INSERT INTO audit_log(ts,actor,action,entity,entity_id,payload,prev_hash,hash)
       VALUES (@ts,@actor,@action,@entity,@entity_id,@payload,@prev_hash,@hash)`
    ).run({ ...row, hash: digest(row) });
  }

  verifyChain(): { valid: boolean; brokenAtId: number | null } {
    let prev = GENESIS;
    for (const r of this.db.prepare('SELECT * FROM audit_log ORDER BY id').iterate() as Iterable<AuditRow>) {
      if (r.prev_hash !== prev || digest(r) !== r.hash) return { valid: false, brokenAtId: r.id };
      prev = r.hash;
    }
    return { valid: true, brokenAtId: null };
  }
}
