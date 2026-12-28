import type { DB } from '../db';
import type { JournalLineInput } from '../../shared/types';
import { AuditService } from './audit.service';
import { JournalService } from './journal.service';
import { bad, inTx } from './errors';
import { addDays, addMonths, isIsoDate, lastDayOfMonth } from '../util/dates';

type Freq = 'monthly' | 'quarterly' | 'yearly';
const STEP: Record<Freq, number> = { monthly: 1, quarterly: 3, yearly: 12 };
interface Row { id: number; name: string; frequency: Freq; next_date: string; end_date: string | null; auto_reverse: number; description: string; lines_json: string; is_active: number; last_run_date: string | null }

export class RecurringService {
  constructor(private db: DB, private journal: JournalService, private audit: AuditService) {}

  list() {
    return (this.db.prepare('SELECT * FROM recurring_templates ORDER BY next_date').all() as Row[]).map((r) => ({
      id: r.id, name: r.name, frequency: r.frequency, nextDate: r.next_date, endDate: r.end_date, autoReverse: !!r.auto_reverse,
      description: r.description, lines: JSON.parse(r.lines_json) as JournalLineInput[], isActive: !!r.is_active, lastRunDate: r.last_run_date
    }));
  }

  create(i: { name: string; frequency: Freq; startDate: string; endDate?: string; autoReverse?: boolean; description?: string; lines: JournalLineInput[] }, actor = 'system') {
    if (!STEP[i.frequency]) throw bad('Invalid frequency');
    if (!isIsoDate(i.startDate) || (i.endDate && !isIsoDate(i.endDate))) throw bad('Invalid dates');
    if (!i.lines || i.lines.length < 2) throw bad('Template needs at least two lines');
    this.journal.validateInput({ date: i.startDate, description: i.name, lines: i.lines });
    return inTx(this.db, () => {
      const r = this.db.prepare(
        `INSERT INTO recurring_templates(name,frequency,next_date,end_date,auto_reverse,description,lines_json) VALUES (?,?,?,?,?,?,?)`
      ).run(i.name, i.frequency, i.startDate, i.endDate ?? null, i.autoReverse ? 1 : 0, i.description ?? i.name, JSON.stringify(i.lines));
      this.audit.append(actor, 'recurring.create', 'recurring_template', Number(r.lastInsertRowid));
      return { id: Number(r.lastInsertRowid) };
    });
  }

  setActive(id: number, active: boolean) { this.db.prepare('UPDATE recurring_templates SET is_active = ? WHERE id = ?').run(active ? 1 : 0, id); }

  /** Posts every occurrence due on or before `asOf` (catching up missed periods). Auto-reversing templates reverse on the first day of the next month. */
  runDue(asOf: string, actor = 'system'): { entries: string[]; reversals: string[]; warnings: string[] } {
    const out = { entries: [] as string[], reversals: [] as string[], warnings: [] as string[] };
    for (const t of this.list().filter((x) => x.isActive)) {
      let next = t.nextDate;
      for (let guard = 0; guard < 36 && next <= asOf && (!t.endDate || next <= t.endDate); guard++) {
        try {
          const e = this.journal.postInput({ date: next, description: t.description, lines: t.lines, sourceType: 'recurring', sourceId: String(t.id) }, actor);
          out.entries.push(e.entryNo);
          if (t.autoReverse) {
            const revDate = addDays(lastDayOfMonth(next.slice(0, 7)), 1);
            try { out.reversals.push(this.journal.reverse(e.id, revDate, actor).entryNo); }
            catch (err) { out.warnings.push(`${e.entryNo}: reversal on ${revDate} failed — ${(err as Error).message}`); }
          }
        } catch (err) {
          out.warnings.push(`${t.name} (${next}): ${(err as Error).message}`);
          break;
        }
        next = addMonths(next, STEP[t.frequency]);
        this.db.prepare('UPDATE recurring_templates SET next_date = ?, last_run_date = ? WHERE id = ?').run(next, asOf, t.id);
      }
    }
    return out;
  }
}
