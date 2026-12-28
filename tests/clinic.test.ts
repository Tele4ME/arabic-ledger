import { describe, it, expect, beforeEach } from 'vitest';
import { setup } from './helpers';
import { dispatch, buildRegistry } from '../src/main/ipc/registry';
import type { SessionUser } from '../src/shared/types';

let t: ReturnType<typeof setup>; let C: any; let doc: number, doc2: number, pat: any, consult: number, xray: number;
const svc = (sku: string, price: string, cat: 'consultation' | 'procedure' | 'pharmacy') => { const id = t.s.inventory.createItem({ sku, nameAr: sku, salePrice: price, vatPct: '0', isStock: false } as never).id; C.saveService({ itemId: id, category: cat }); return id; };
const DAY = '2026-06-10';

beforeEach(() => {
  t = setup(); t.s.plugins.enable('clinic', 'admin');
  C = t.s.plugins.service<any>('clinic').clinic.attach(t.s);
  doc = C.saveDoctor({ nameAr: 'د. سامر', specialty: 'عام' }).id; doc2 = C.saveDoctor({ nameAr: 'د. ليلى' }).id;
  pat = C.createPatient({ nameAr: 'محمد علي', phone: '0500000001', nationalId: '1010', birthDate: '1990-01-01', gender: 'male' }, 'rec');
  consult = svc('CONSULT', '100.00', 'consultation'); xray = svc('XRAY', '250.00', 'procedure');
});

describe('patients and appointments', () => {
  it('creates a numbered file with a billing account; refuses duplicate ID numbers; search finds by name, phone and file number', () => {
    expect(pat.file_no).toMatch(/^P-.*000001$/); expect(pat.contact_id).toBeGreaterThan(0);
    expect(t.code(() => C.createPatient({ nameAr: 'آخر', nationalId: '1010' }, 'rec'))).toBe('LEDGER_INVALID_INPUT');
    expect(t.code(() => C.createPatient({ nameAr: 'مستقبلي', birthDate: '2999-01-01' }, 'rec'))).toBe('LEDGER_INVALID_INPUT');
    expect(C.searchPatients('محمد')).toHaveLength(1); expect(C.searchPatients('0500000001')).toHaveLength(1); expect(C.searchPatients(pat.file_no)).toHaveLength(1); expect(C.searchPatients('zzz')).toHaveLength(0);
  });
  it('protects doctors and patients from double booking; cancelled slots are free again', () => {
    const a = C.book({ patientId: pat.id, doctorId: doc, startAt: `${DAY}T09:00`, durationMin: 30 }, 'rec');
    expect(a.end_at).toBe(`${DAY}T09:30`);
    const p2 = C.createPatient({ nameAr: 'مريض ثاني' }, 'rec');
    expect(t.code(() => C.book({ patientId: p2.id, doctorId: doc, startAt: `${DAY}T09:15`, durationMin: 15 }, 'rec'))).toBe('LEDGER_BAD_STATE');
    expect(t.code(() => C.book({ patientId: pat.id, doctorId: doc2, startAt: `${DAY}T09:00` }, 'rec'))).toBe('LEDGER_BAD_STATE');   // same patient elsewhere
    expect(t.code(() => C.book({ patientId: p2.id, doctorId: doc, startAt: `${DAY}T09:30`, durationMin: 15 }, 'rec'))).toBe('NO_ERROR');   // back to back is fine
    expect(t.code(() => C.book({ patientId: p2.id, doctorId: doc, startAt: '2026-06-10 09:30' }, 'rec'))).toBe('LEDGER_INVALID_INPUT');
    C.setAppointmentStatus(a.id, 'cancelled', 'rec');
    expect(t.code(() => C.book({ patientId: p2.id, doctorId: doc2, startAt: `${DAY}T09:00` }, 'rec'))).toBe('NO_ERROR');
    expect(C.agenda(DAY, doc)).toHaveLength(2);
    expect(t.code(() => C.setAppointmentStatus(a.id, 'no_show', 'rec'))).toBe('LEDGER_BAD_STATE');
  });
});

describe('visit → invoice', () => {
  it('check-in opens a visit; completed visit becomes an invoice to the patient account; the visit is then frozen', () => {
    const a = C.book({ patientId: pat.id, doctorId: doc, startAt: `${DAY}T10:00` }, 'rec');
    const v0 = C.checkIn(a.id, 'rec'); expect(v0.number).toMatch(/^V-.*000001$/); expect(v0.payer_contact_id).toBe(pat.contact_id);
    expect(t.code(() => C.checkIn(a.id, 'rec'))).toBe('LEDGER_BAD_STATE');
    expect(t.code(() => C.addService({ visitId: v0.id, itemId: 99999 }))).toBe('LEDGER_INVALID_INPUT');
    C.addService({ visitId: v0.id, itemId: consult }); C.addService({ visitId: v0.id, itemId: xray, discountPct: 10 });
    const v = C.visit(v0.id); expect(v.subtotalMinor).toBe(10000 + 22500);
    expect(t.code(() => C.invoice(v0.id, {}, 'rec'))).toBe('LEDGER_BAD_STATE');                    // not completed
    C.complete(v0.id, 'doc');
    expect(C.appointment(a.id).status).toBe('completed');
    expect(t.code(() => C.addService({ visitId: v0.id, itemId: consult }))).toBe('LEDGER_BAD_STATE');
    const r = C.invoice(v0.id, { issue: true }, 'rec');
    expect(r.visit.status).toBe('invoiced'); expect(r.invoice.totalMinor ?? r.invoice.total_minor).toBe(32500);
    expect(t.s.contacts.balance(pat.contact_id).receivableMinor).toBe(32500);
    expect(C.file(pat.id).balanceMinor).toBe(32500);
    expect(t.code(() => t.db.prepare(`UPDATE clinic_visits SET visit_date = '2026-01-01' WHERE id = ?`).run(v0.id))).toContain('LEDGER_POSTED_IMMUTABLE');
    expect(t.code(() => C.cancelVisit(v0.id, 'x'))).toBe('LEDGER_BAD_STATE');
    expect(C.doctorRevenue('2026-01-01', '2026-12-31')).toEqual([{ doctor: 'د. سامر', visits: 1, revenue_minor: 32500 }]);
  });
  it('bills an insurer when one is on file; an empty visit cannot be invoiced; a cancelled visit is final', () => {
    const ins = t.s.contacts.create({ kind: 'customer', nameAr: 'شركة التأمين' });
    const p = C.createPatient({ nameAr: 'مؤمّن', insurerContactId: ins.id }, 'rec');
    const v = C.openVisit({ patientId: p.id, doctorId: doc, date: DAY }, 'rec');
    expect(v.payer_contact_id).toBe(ins.id);
    C.complete(v.id, 'doc'); expect(t.code(() => C.invoice(v.id, {}, 'rec'))).toBe('LEDGER_INVALID_INPUT');
    const v2 = C.openVisit({ patientId: pat.id, doctorId: doc }, 'rec');
    C.cancelVisit(v2.id, 'mgr'); expect(t.code(() => C.complete(v2.id, 'x'))).toBe('LEDGER_BAD_STATE');
    expect(t.code(() => t.db.prepare(`DELETE FROM clinic_visits WHERE id = ?`).run(v2.id))).toContain('LEDGER_POSTED_IMMUTABLE');
  });
});

describe('channels', () => {
  it('reception books and bills but cannot manage doctors or see revenue; doctors likewise; module must be on', async () => {
    const reg = buildRegistry(t.s, { backupDir: () => '/tmp', restore: async () => undefined });
    const u = (role: string): SessionUser => ({ id: 1, username: role, displayName: role, role, scope: { ...t.scope, companyName: 'c', branchName: 'b' } });
    const call = (role: string, ch: string, p: unknown = {}) => dispatch(reg, ch, p, u(role), { window: 'main', webContentsId: 1 });
    expect((await call('receptionist', 'clinic:searchPatients', { q: 'x' })).ok).toBe(true);
    expect((await call('receptionist', 'clinic:createPatient', { nameAr: 'جديد' })).ok).toBe(true);
    expect((await call('receptionist', 'clinic:saveDoctor', { nameAr: 'x' })).ok).toBe(false);
    expect((await call('receptionist', 'clinic:doctorRevenue', { from: '2026-01-01', to: '2026-12-31' })).ok).toBe(false);
    expect((await call('receptionist', 'journal:list', {})).ok).toBe(false);
    expect((await call('branch_manager', 'clinic:doctorRevenue', { from: '2026-01-01', to: '2026-12-31' })).ok).toBe(true);
    expect((await call('cashier', 'clinic:doctors')).ok).toBe(false);
    expect((await call('receptionist', 'clinic:book', { patientId: 'x' })).ok).toBe(false);
    t.s.plugins.disable('clinic', 'admin'); expect((await call('admin', 'clinic:doctors')).ok).toBe(false);
  });
});
