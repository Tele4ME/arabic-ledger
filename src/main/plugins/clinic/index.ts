import { z } from 'zod';
import type { PluginManifest, PluginHandler } from '../types';
import { CORE_API } from '../types';
import { ClinicService } from './clinic.service';
import { isoDate, dec } from '../../../shared/schemas';

/** Clinic — administration and billing only (no clinical records). Permissions: clinic.read / clinic.write (front desk and doctors), clinic.manage (doctors, services, revenue). */
const int = z.number().int().positive(); const text = (n: number) => z.string().max(n); const uid = z.string().min(1).max(40);
const dt = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
const S = {
  doctor: z.object({ id: int.optional(), nameAr: text(80).min(1), nameEn: text(80).optional(), specialty: text(80).optional(), employeeId: int.optional(), isActive: z.boolean().optional() }),
  service: z.object({ itemId: int, category: z.enum(['consultation', 'procedure', 'pharmacy']), durationMin: z.number().int().min(5).max(480).optional(), isActive: z.boolean().optional() }),
  patient: z.object({ nameAr: text(120).min(1), nameEn: text(120).optional(), birthDate: isoDate.optional(), gender: z.enum(['male', 'female']).optional(), phone: text(30).optional(), nationalId: text(30).optional(), insurerContactId: int.optional(), notes: text(500).optional() }),
  patientUpd: z.object({ id: int, nameAr: text(120).optional(), nameEn: text(120).optional(), phone: text(30).optional(), insurerContactId: int.nullable().optional(), notes: text(500).optional(), isActive: z.boolean().optional() }),
  book: z.object({ patientId: int, doctorId: int, startAt: dt, durationMin: z.number().int().min(5).max(480).optional(), reason: text(200).optional() }),
  apptRef: z.object({ id: uid }), apptStatus: z.object({ id: uid, status: z.enum(['cancelled', 'no_show']) }),
  openVisit: z.object({ patientId: int, doctorId: int, payerContactId: int.optional(), date: isoDate.optional() }),
  addService: z.object({ visitId: uid, itemId: int, qty: dec.optional(), unitPrice: dec.optional(), discountPct: z.number().min(0).max(100).optional() }),
  removeLine: z.object({ visitId: uid, lineId: int }), visitRef: z.object({ visitId: uid }),
  invoice: z.object({ visitId: uid, issue: z.boolean().optional(), date: isoDate.optional() }),
  q: z.object({ q: text(60).optional() }), agenda: z.object({ date: isoDate, doctorId: int.optional() }), range: z.object({ from: isoDate, to: isoDate }),
  visits: z.object({ date: isoDate.optional(), status: z.enum(['open', 'completed', 'invoiced', 'cancelled']).optional() }), none: z.object({}).passthrough(), id: z.object({ id: int })
};

export const clinicPlugin: PluginManifest<{ clinic: ClinicService }> = {
  id: 'clinic', version: '0.21.0', coreApi: CORE_API,
  name: { ar: 'العيادة', en: 'Clinic' }, licenseFeature: 'clinic',
  roles: ['receptionist', 'doctor'],
  permissions: {
    branch_manager: ['clinic.*'], accountant: ['clinic.read'],
    receptionist: ['clinic.read', 'clinic.write', 'items.read', 'contacts.read'],
    doctor: ['clinic.read', 'clinic.write', 'items.read']
  },
  roleHomes: { receptionist: { page: 'clinic' }, doctor: { page: 'clinic' } },
  stockMoveKinds: [], windows: [],
  nav: [{ key: 'clinic', group: ['العيادة', 'Clinic'], ar: 'العيادة', en: 'Clinic', roles: ['admin', 'branch_manager', 'accountant', 'receptionist', 'doctor'], page: 'clinic' }],
  enrollResetTables: [],
  createServices: (db) => ({ clinic: new ClinicService(db) }),
  channels: ({ svc, services }) => {
    const C = () => svc().clinic.attach(services());
    const h = (perm: string, fn: PluginHandler['fn'], schema?: z.ZodType): PluginHandler => ({ perm, fn, schema });
    return {
      'clinic:doctors': h('clinic.read', () => C().doctors(true)),
      'clinic:saveDoctor': h('clinic.manage', (p) => C().saveDoctor(p as never), S.doctor),
      'clinic:services': h('clinic.read', () => C().services()),
      'clinic:saveService': h('clinic.manage', (p) => C().saveService(p as never), S.service),
      'clinic:searchPatients': h('clinic.read', (p) => C().searchPatients(String(p.q ?? '')), S.q),
      'clinic:createPatient': h('clinic.write', (p, u) => C().createPatient(p as never, u.username), S.patient),
      'clinic:updatePatient': h('clinic.write', (p, u) => C().updatePatient(Number(p.id), p as never, u.username), S.patientUpd),
      'clinic:file': h('clinic.read', (p) => C().file(Number(p.id)), S.id),
      'clinic:book': h('clinic.write', (p, u) => C().book(p as never, u.username), S.book),
      'clinic:agenda': h('clinic.read', (p) => C().agenda(String(p.date), p.doctorId), S.agenda),
      'clinic:setAppointmentStatus': h('clinic.write', (p, u) => C().setAppointmentStatus(p.id, p.status, u.username), S.apptStatus),
      'clinic:checkIn': h('clinic.write', (p, u) => C().checkIn(p.id, u.username), S.apptRef),
      'clinic:openVisit': h('clinic.write', (p, u) => C().openVisit(p as never, u.username), S.openVisit),
      'clinic:visits': h('clinic.read', (p) => C().visits(p as never), S.visits),
      'clinic:visit': h('clinic.read', (p) => C().visit(String(p.id))),
      'clinic:addService': h('clinic.write', (p) => C().addService(p as never), S.addService),
      'clinic:removeLine': h('clinic.write', (p) => C().removeLine(p.visitId, p.lineId), S.removeLine),
      'clinic:completeVisit': h('clinic.write', (p, u) => C().complete(p.visitId, u.username), S.visitRef),
      'clinic:cancelVisit': h('clinic.manage', (p, u) => C().cancelVisit(p.visitId, u.username), S.visitRef),
      'clinic:invoiceVisit': h('clinic.write', (p, u) => C().invoice(p.visitId, p as never, u.username), S.invoice),
      'clinic:doctorRevenue': h('clinic.manage', (p) => C().doctorRevenue(p.from, p.to), S.range)
    };
  }
};
