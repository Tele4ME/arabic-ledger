import { normalizeDigits } from '../../../shared/money';
import type { DB } from '../../db';
import { currentScope } from '../../db/scope';
import { toDecimalString } from '../../../shared/money';
import { bad, badState, notFound, inTx } from '../../services/errors';
import { nextNumber } from '../../util/sequence';
import { today, isIsoDate } from '../../util/dates';
import type { Services } from '../../services';

type Row = Record<string, any>;
const DT = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/;
const addMin = (dt: string, m: number): string => {
  const d = new Date(`${dt}:00Z`); d.setUTCMinutes(d.getUTCMinutes() + m);
  return d.toISOString().slice(0, 16);
};

/**
 * Clinic administration and billing: patients (each with a billing account), doctors, a service catalog on top of items, appointments with
 * double-booking protection, visits and the invoice a visit turns into. It stores NO clinical data (diagnosis, prescriptions, results).
 */
export class ClinicService {
  private core!: Services;
  constructor(private db: DB) {}
  attach(core: Services): this { this.core = core; return this; }
  private sc() { const s = currentScope(); return { companyId: s.companyId, branchId: s.branchId }; }
  private mu() { return this.core.settings.base().minorUnits; }

  // ───────────── doctors, services ─────────────
  saveDoctor(i: { id?: number; nameAr: string; nameEn?: string; specialty?: string; employeeId?: number; isActive?: boolean }) {
    if (!i.nameAr?.trim()) throw bad('Doctor name is required');
    const c = this.sc().companyId;
    if (i.id) {
      const r = this.db.prepare('UPDATE clinic_doctors SET name_ar=?, name_en=?, specialty=?, employee_id=?, is_active=? WHERE id=? AND company_id=?').run(i.nameAr, i.nameEn ?? null, i.specialty ?? '', i.employeeId ?? null, i.isActive === false ? 0 : 1, i.id, c);
      if (!r.changes) throw notFound('Doctor');
      return this.db.prepare('SELECT * FROM clinic_doctors WHERE id = ?').get(i.id) as Row;
    }
    const r = this.db.prepare('INSERT INTO clinic_doctors(company_id,name_ar,name_en,specialty,employee_id) VALUES (?,?,?,?,?) RETURNING *').get(c, i.nameAr, i.nameEn ?? null, i.specialty ?? '', i.employeeId ?? null) as Row;
    return r;
  }
  doctors(all = false) { return this.db.prepare(`SELECT * FROM clinic_doctors WHERE company_id = ? ${all ? '' : 'AND is_active = 1'} ORDER BY name_ar`).all(this.sc().companyId) as Row[]; }
  /** Registers an existing billable item as a clinic service. */
  saveService(i: { itemId: number; category: 'consultation' | 'procedure' | 'pharmacy'; durationMin?: number; isActive?: boolean }) {
    const it = this.core.inventory.getItem(i.itemId);
    const c = this.sc().companyId;
    this.db.prepare(`INSERT INTO clinic_services(company_id,item_id,category,duration_min,is_active) VALUES (?,?,?,?,?) ON CONFLICT(item_id) DO UPDATE SET category=excluded.category, duration_min=excluded.duration_min, is_active=excluded.is_active`)
      .run(c, it.id, i.category, i.durationMin ?? 15, i.isActive === false ? 0 : 1);
    return this.services().find((s) => s.item_id === it.id)!;
  }
  services() { return this.db.prepare(`SELECT s.*, i.name_ar, i.sale_price_minor, i.vat_bp FROM clinic_services s JOIN items i ON i.id = s.item_id WHERE s.company_id = ? AND s.is_active = 1 ORDER BY s.category, i.name_ar`).all(this.sc().companyId) as Row[]; }

  // ───────────── patients ─────────────
  /** Creates the patient and, unless one is given, a customer account to bill through. */
  createPatient(i: { nameAr: string; nameEn?: string; birthDate?: string; gender?: 'male' | 'female'; phone?: string; nationalId?: string; insurerContactId?: number; notes?: string }, actor: string) {
    return inTx(this.db, () => {
      if (!i.nameAr?.trim()) throw bad('Patient name is required');
      if (i.birthDate && (!isIsoDate(i.birthDate) || i.birthDate > today())) throw bad('Birth date is invalid');
      const c = this.sc().companyId;
      if (i.nationalId && this.db.prepare('SELECT 1 FROM clinic_patients WHERE company_id = ? AND national_id = ?').get(c, i.nationalId)) throw bad('A patient with this ID number already exists');
      const fileNo = nextNumber(this.db, 'clinic_patient', 'P', 6);
      const contact = this.core.contacts.create({ kind: 'customer', nameAr: i.nameAr, nameEn: i.nameEn, phone: i.phone });
      const r = this.db.prepare('INSERT INTO clinic_patients(company_id,file_no,name_ar,name_en,birth_date,gender,phone,national_id,contact_id,insurer_contact_id,notes) VALUES (?,?,?,?,?,?,?,?,?,?,?) RETURNING id')
        .get(c, fileNo, i.nameAr.trim(), i.nameEn ?? null, i.birthDate ?? null, i.gender ?? null, i.phone ?? null, i.nationalId ?? null, contact.id, i.insurerContactId ?? null, i.notes ?? '') as { id: number };
      this.core.audit.append(actor, 'patient.create', 'clinic_patient', r.id, { fileNo });
      return this.patient(r.id);
    });
  }
  updatePatient(id: number, i: { nameAr?: string; nameEn?: string; phone?: string; insurerContactId?: number | null; notes?: string; isActive?: boolean }, actor: string) {
    const p = this.patient(id);
    this.db.prepare('UPDATE clinic_patients SET name_ar=?, name_en=?, phone=?, insurer_contact_id=?, notes=?, is_active=? WHERE id=?')
      .run(i.nameAr ?? p.name_ar, i.nameEn ?? p.name_en, i.phone ?? p.phone, i.insurerContactId === undefined ? p.insurer_contact_id : i.insurerContactId, i.notes ?? p.notes, i.isActive === undefined ? p.is_active : i.isActive ? 1 : 0, id);
    this.core.audit.append(actor, 'patient.update', 'clinic_patient', id);
    return this.patient(id);
  }
  patient(id: number): Row {
    const p = this.db.prepare('SELECT * FROM clinic_patients WHERE id = ? AND company_id = ?').get(id, this.sc().companyId) as Row | undefined;
    if (!p) throw notFound('Patient');
    return p;
  }
  searchPatients(q: string) {
    const like = `%${(q ?? '').trim()}%`;
    return this.db.prepare(`SELECT id, file_no, name_ar, phone, birth_date, is_active FROM clinic_patients WHERE company_id = ? AND (file_no LIKE ? OR name_ar LIKE ? OR name_en LIKE ? OR phone LIKE ? OR national_id = ?) ORDER BY name_ar LIMIT 50`)
      .all(this.sc().companyId, like, like, like, like, (q ?? '').trim()) as Row[];
  }
  /** Patient file: details, appointments, visits and what the patient's billing account owes. */
  file(id: number) {
    const p = this.patient(id);
    const visits = this.db.prepare(`SELECT v.id, v.number, v.visit_date, v.status, v.invoice_id, d.name_ar AS doctor FROM clinic_visits v JOIN clinic_doctors d ON d.id = v.doctor_id WHERE v.patient_id = ? ORDER BY v.visit_date DESC, v.number DESC LIMIT 100`).all(id) as Row[];
    const appts = this.db.prepare(`SELECT a.id, a.start_at, a.status, a.reason, d.name_ar AS doctor FROM clinic_appointments a JOIN clinic_doctors d ON d.id = a.doctor_id WHERE a.patient_id = ? ORDER BY a.start_at DESC LIMIT 100`).all(id) as Row[];
    return { patient: p, visits, appointments: appts, balanceMinor: p.contact_id ? this.core.contacts.balance(p.contact_id).receivableMinor : 0 };
  }

  // ───────────── appointments ─────────────
  book(i: { patientId: number; doctorId: number; startAt: string; durationMin?: number; reason?: string }, actor: string) {
    return inTx(this.db, () => {
      const s = this.sc();
      if (!DT.test(i.startAt)) throw bad('Start must be YYYY-MM-DDTHH:MM');
      const dur = i.durationMin ?? 15; if (!(dur >= 5 && dur <= 480)) throw bad('Duration must be 5–480 minutes');
      const pat = this.patient(i.patientId); if (!pat.is_active) throw badState('This patient file is inactive');
      const doc = this.db.prepare('SELECT * FROM clinic_doctors WHERE id = ? AND company_id = ?').get(i.doctorId, s.companyId) as Row | undefined;
      if (!doc) throw notFound('Doctor'); if (!doc.is_active) throw badState('This doctor is not active');
      const end = addMin(i.startAt, dur);
      const clash = this.db.prepare(`SELECT a.start_at FROM clinic_appointments a WHERE a.doctor_id = ? AND a.status IN ('booked','arrived') AND a.start_at < ? AND a.end_at > ?`).get(i.doctorId, end, i.startAt) as { start_at: string } | undefined;
      if (clash) throw badState(`The doctor already has an appointment at ${clash.start_at.replace('T', ' ')}`);
      const same = this.db.prepare(`SELECT 1 FROM clinic_appointments WHERE patient_id = ? AND status IN ('booked','arrived') AND start_at < ? AND end_at > ?`).get(i.patientId, end, i.startAt);
      if (same) throw badState('The patient already has an appointment at this time');
      const r = this.db.prepare('INSERT INTO clinic_appointments(company_id,branch_id,patient_id,doctor_id,start_at,end_at,reason,created_by) VALUES (?,?,?,?,?,?,?,?) RETURNING id').get(s.companyId, s.branchId, i.patientId, i.doctorId, i.startAt, end, i.reason ?? '', actor) as { id: string };
      this.core.audit.append(actor, 'appointment.book', 'clinic_appointment', r.id);
      return this.appointment(r.id);
    });
  }
  appointment(id: string): Row {
    const a = this.db.prepare('SELECT * FROM clinic_appointments WHERE id = ? AND company_id = ? AND branch_id = ?').get(id, this.sc().companyId, this.sc().branchId) as Row | undefined;
    if (!a) throw notFound('Appointment');
    return a;
  }
  /** Day agenda (all doctors or one). */
  agenda(date: string, doctorId?: number) {
    if (!isIsoDate(date)) throw bad('Invalid date');
    const s = this.sc();
    return this.db.prepare(`SELECT a.id, a.start_at, a.end_at, a.status, a.reason, p.id AS patient_id, p.name_ar AS patient, p.file_no, d.id AS doctor_id, d.name_ar AS doctor FROM clinic_appointments a JOIN clinic_patients p ON p.id = a.patient_id JOIN clinic_doctors d ON d.id = a.doctor_id
      WHERE a.company_id = ? AND a.branch_id = ? AND substr(a.start_at,1,10) = ? AND (? IS NULL OR a.doctor_id = ?) ORDER BY a.start_at`).all(s.companyId, s.branchId, date, doctorId ?? null, doctorId ?? null) as Row[];
  }
  setAppointmentStatus(id: string, status: 'cancelled' | 'no_show', actor: string) {
    const a = this.appointment(id);
    if (!['booked', 'arrived'].includes(a.status) || (status === 'no_show' && a.status !== 'booked')) throw badState(`Appointment is ${a.status}`);
    this.db.prepare('UPDATE clinic_appointments SET status = ? WHERE id = ?').run(status, id);
    this.core.audit.append(actor, `appointment.${status}`, 'clinic_appointment', id);
    return this.appointment(id);
  }
  /** Patient arrived: opens the visit (billed to the patient's account unless an insurer is on file) and, if the doctor's consultation is known, nothing is added automatically. */
  checkIn(appointmentId: string, actor: string) {
    return inTx(this.db, () => {
      const a = this.appointment(appointmentId);
      if (a.status !== 'booked') throw badState(`Appointment is ${a.status}`);
      this.db.prepare(`UPDATE clinic_appointments SET status = 'arrived' WHERE id = ?`).run(a.id);
      return this.openVisit({ patientId: a.patient_id, doctorId: a.doctor_id, appointmentId: a.id }, actor);
    });
  }

  // ───────────── visits & billing ─────────────
  openVisit(i: { patientId: number; doctorId: number; appointmentId?: string; payerContactId?: number; date?: string }, actor: string) {
    return inTx(this.db, () => {
      const s = this.sc(), pat = this.patient(i.patientId);
      if (!this.db.prepare('SELECT 1 FROM clinic_doctors WHERE id = ? AND company_id = ? AND is_active = 1').get(i.doctorId, s.companyId)) throw notFound('Doctor');
      const payer = i.payerContactId ?? pat.insurer_contact_id ?? pat.contact_id;
      if (!payer) throw bad('The patient has no billing account');
      const number = nextNumber(this.db, 'clinic_visit', 'V');
      const r = this.db.prepare('INSERT INTO clinic_visits(company_id,branch_id,number,patient_id,doctor_id,appointment_id,visit_date,payer_contact_id,created_by) VALUES (?,?,?,?,?,?,?,?,?) RETURNING id')
        .get(s.companyId, s.branchId, number, i.patientId, i.doctorId, i.appointmentId ?? null, i.date ?? today(), payer, actor) as { id: string };
      this.core.audit.append(actor, 'visit.open', 'clinic_visit', r.id, { number });
      return this.visit(r.id);
    });
  }
  private visitRow(id: string): Row {
    const v = this.db.prepare('SELECT * FROM clinic_visits WHERE id = ? AND company_id = ? AND branch_id = ?').get(id, this.sc().companyId, this.sc().branchId) as Row | undefined;
    if (!v) throw notFound('Visit');
    return v;
  }
  visit(id: string) {
    const v = this.visitRow(id);
    const lines = this.db.prepare('SELECT * FROM clinic_visit_lines WHERE visit_id = ? ORDER BY line_no').all(id) as Row[];
    const total = lines.reduce((a, l) => a + Math.round(l.qty_milli * l.unit_price_minor / 1000 * (10000 - l.discount_bp) / 10000), 0);
    return { ...v, patient: this.patient(v.patient_id).name_ar, doctor: (this.db.prepare('SELECT name_ar FROM clinic_doctors WHERE id = ?').get(v.doctor_id) as Row).name_ar, lines, subtotalMinor: total };
  }
  visits(f: { date?: string; status?: string } = {}) {
    const s = this.sc();
    return this.db.prepare(`SELECT v.id, v.number, v.visit_date, v.status, p.name_ar AS patient, d.name_ar AS doctor FROM clinic_visits v JOIN clinic_patients p ON p.id = v.patient_id JOIN clinic_doctors d ON d.id = v.doctor_id
      WHERE v.company_id = ? AND v.branch_id = ? AND (? IS NULL OR v.visit_date = ?) AND (? IS NULL OR v.status = ?) ORDER BY v.visit_date DESC, v.number DESC LIMIT 200`).all(s.companyId, s.branchId, f.date ?? null, f.date ?? null, f.status ?? null, f.status ?? null) as Row[];
  }
  /** Adds a catalog service at its list price (or a price/discount given by the caller). */
  addService(i: { visitId: string; itemId: number; qty?: string; unitPrice?: string; discountPct?: number }) {
    return inTx(this.db, () => {
      const v = this.visitRow(i.visitId);
      if (v.status !== 'open') throw badState(`Visit ${v.number} is ${v.status}`);
      const svc = this.db.prepare('SELECT * FROM clinic_services WHERE item_id = ? AND company_id = ? AND is_active = 1').get(i.itemId, v.company_id) as Row | undefined;
      if (!svc) throw bad('This item is not a clinic service');
      const it = this.core.inventory.getItem(i.itemId);
      const m = /^(\d+)(?:\.(\d{1,3}))?$/.exec(normalizeDigits(String(i.qty ?? '1'))); if (!m) throw bad('Invalid quantity');
      const qty = Number(m[1]) * 1000 + Number((m[2] ?? '').padEnd(3, '0') || '0'); if (qty <= 0) throw bad('Quantity must be positive');
      let price = it.salePriceMinor;
      if (i.unitPrice != null) { const p = /^(\d+)(?:\.(\d+))?$/.exec(normalizeDigits(String(i.unitPrice))); const mu = this.mu(); if (!p || (p[2] ?? '').length > mu) throw bad('Invalid price'); price = Number(p[1]) * 10 ** mu + Number((p[2] ?? '').padEnd(mu, '0') || '0'); }
      const bp = Math.round((i.discountPct ?? 0) * 100); if (bp < 0 || bp > 10000) throw bad('Discount must be 0–100%');
      const n = ((this.db.prepare('SELECT COALESCE(MAX(line_no),0) AS n FROM clinic_visit_lines WHERE visit_id = ?').get(v.id) as { n: number }).n) + 1;
      this.db.prepare('INSERT INTO clinic_visit_lines(visit_id,line_no,item_id,description,qty_milli,unit_price_minor,discount_bp) VALUES (?,?,?,?,?,?,?)').run(v.id, n, it.id, it.nameAr, qty, price, bp);
      return this.visit(v.id);
    });
  }
  removeLine(visitId: string, lineId: number) {
    const v = this.visitRow(visitId);
    if (v.status !== 'open') throw badState(`Visit ${v.number} is ${v.status}`);
    this.db.prepare('DELETE FROM clinic_visit_lines WHERE id = ? AND visit_id = ?').run(lineId, v.id);
    return this.visit(v.id);
  }
  complete(visitId: string, actor: string) {
    return inTx(this.db, () => {
      const v = this.visitRow(visitId);
      if (v.status !== 'open') throw badState(`Visit ${v.number} is ${v.status}`);
      this.db.prepare(`UPDATE clinic_visits SET status = 'completed' WHERE id = ?`).run(v.id);
      if (v.appointment_id) this.db.prepare(`UPDATE clinic_appointments SET status = 'completed' WHERE id = ? AND status = 'arrived'`).run(v.appointment_id);
      this.core.audit.append(actor, 'visit.complete', 'clinic_visit', v.id);
      return this.visit(v.id);
    });
  }
  cancelVisit(visitId: string, actor: string) {
    const v = this.visitRow(visitId);
    if (!['open', 'completed'].includes(v.status)) throw badState(`Visit ${v.number} is ${v.status}`);
    if (v.status === 'completed') this.db.prepare(`UPDATE clinic_visits SET status = 'open' WHERE id = ?`).run(v.id);
    this.db.prepare(`UPDATE clinic_visits SET status = 'cancelled' WHERE id = ?`).run(v.id);
    this.core.audit.append(actor, 'visit.cancel', 'clinic_visit', v.id);
    return this.visit(v.id);
  }
  /** Turns a completed visit into a sales invoice to the payer (draft by default, issued on request). */
  invoice(visitId: string, opts: { issue?: boolean; date?: string }, actor: string) {
    return inTx(this.db, () => {
      const v = this.visitRow(visitId), mu = this.mu();
      if (v.status !== 'completed') throw badState('Complete the visit before invoicing it');
      const lines = this.db.prepare('SELECT * FROM clinic_visit_lines WHERE visit_id = ? ORDER BY line_no').all(v.id) as Row[];
      if (!lines.length) throw bad('The visit has no services to bill');
      const pat = this.patient(v.patient_id);
      const date = opts.date ?? v.visit_date;
      const draft = this.core.invoices.createDraft({ kind: 'sales', contactId: v.payer_contact_id, issueDate: date, notes: `${v.number} — ${pat.file_no} ${pat.name_ar}`,
        lines: lines.map((l) => ({ itemId: l.item_id, description: l.description, qty: toDecimalString(l.qty_milli, 3), unitPrice: toDecimalString(l.unit_price_minor, mu), discountPct: toDecimalString(l.discount_bp, 2) })) }, actor);
      const inv = opts.issue ? this.core.invoices.issue(draft.id, actor) : draft;
      this.db.prepare(`UPDATE clinic_visits SET status = 'invoiced', invoice_id = ? WHERE id = ?`).run(draft.id, v.id);
      this.core.audit.append(actor, 'visit.invoice', 'clinic_visit', v.id, { invoice: draft.id });
      return { visit: this.visit(v.id), invoice: inv };
    });
  }
  /** Billed services per doctor for invoiced visits in a period (before VAT). */
  doctorRevenue(from: string, to: string) {
    return this.db.prepare(`SELECT d.name_ar AS doctor, COUNT(DISTINCT v.id) AS visits, COALESCE(SUM(CAST(ROUND(l.qty_milli * l.unit_price_minor / 1000.0 * (10000 - l.discount_bp) / 10000.0) AS INTEGER)),0) AS revenue_minor
      FROM clinic_visits v JOIN clinic_doctors d ON d.id = v.doctor_id JOIN clinic_visit_lines l ON l.visit_id = v.id WHERE v.company_id = ? AND v.branch_id = ? AND v.status = 'invoiced' AND v.visit_date BETWEEN ? AND ? GROUP BY d.id ORDER BY revenue_minor DESC`)
      .all(this.sc().companyId, this.sc().branchId, from, to) as Row[];
  }
}
