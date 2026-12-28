import type { DB } from '../db';
import { parseMoney, toDecimalString } from '../../shared/money';
import { SettingsService } from './settings.service';
import { InvoicesService, type InvoiceLineInput } from './invoices.service';
import { PaymentsService } from './payments.service';
import { bad, inTx } from './errors';

/** Point-of-sale checkout: one atomic step = invoice + stock + GL + receipt(s). Works fully offline (local DB). */
export class PosService {
  constructor(private db: DB, private settings: SettingsService, private invoices: InvoicesService, private payments: PaymentsService) {}

  checkout(i: { contactId?: number; date: string; lines: InvoiceLineInput[]; payments: { method: 'cash' | 'card' | 'bank'; amount: string }[] }, actor = 'system') {
    const mu = this.settings.base().minorUnits;
    return inTx(this.db, () => {
      const walkIn = (this.db.prepare(`SELECT id FROM contacts WHERE code = 'CASH'`).get() as { id: number } | undefined)?.id;
      const contactId = i.contactId ?? walkIn;
      if (!contactId) throw bad('No customer selected and no walk-in customer exists');
      const draft = this.invoices.createDraft({ kind: 'sales', contactId, issueDate: i.date, lines: i.lines }, actor);
      const issued = this.invoices.issue(draft.id, actor);
      const tendered = i.payments.reduce((s, p) => s + parseMoney(p.amount, mu), 0);
      if (tendered < issued.totalMinor) throw bad(`Payments (${toDecimalString(tendered, mu)}) do not cover the total (${toDecimalString(issued.totalMinor, mu)})`);
      let remaining = issued.totalMinor;
      const receipts = [];
      for (const p of i.payments) {
        const pay = Math.min(parseMoney(p.amount, mu), remaining);
        if (pay <= 0) continue;
        receipts.push(this.payments.record({ kind: 'receipt', contactId, date: i.date, method: p.method, amount: toDecimalString(pay, mu), allocations: [{ invoiceId: issued.id, amount: toDecimalString(pay, mu) }] }, actor));
        remaining -= pay;
      }
      return { invoice: this.invoices.get(issued.id), receipts, changeMinor: tendered - issued.totalMinor };
    });
  }
}
