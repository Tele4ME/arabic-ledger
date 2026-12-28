import { useState } from 'react';
import { call } from '../api';
import { Btn, Loading, useAct, useApp, useLoad } from '../ui';
import type { LicenseStatus } from '../../shared/license';

const stateText = (tr: (ar: string, en: string) => string, s: LicenseStatus): string => ({
  trial: tr('نسخة تجريبية', 'Trial'), trial_expired: tr('انتهت التجربة — قراءة فقط', 'Trial ended — read-only'), licensed: tr('مرخّص', 'Licensed'),
  grace: tr('الترخيص منتهٍ — فترة سماح', 'License expired — grace period'), expired: tr('الترخيص منتهٍ — قراءة فقط', 'License expired — read-only'),
  clock: tr('ساعة الجهاز خاطئة — قراءة فقط', 'Clock set back — read-only')
}[s.state]);

/** Thin status line shown above the work area (and in the kiosk bar). Nothing when everything is fine. */
export function LicenseBanner({ lic, admin }: { lic: LicenseStatus | null; admin: boolean }) {
  const { tr } = useApp();
  if (!lic) return null;
  const lines: { kind: 'info' | 'warn' | 'error'; text: string }[] = [];
  if (lic.state === 'trial') lines.push({ kind: (lic.trialDaysLeft ?? 0) <= 7 ? 'warn' : 'info', text: tr(`نسخة تجريبية: متبقٍ ${lic.trialDaysLeft} يوم`, `Trial: ${lic.trialDaysLeft} day(s) left`) });
  if (lic.state === 'grace') lines.push({ kind: 'warn', text: tr(`انتهى الترخيص — فترة سماح: متبقٍ ${lic.graceDaysLeft} يوم قبل التحويل إلى القراءة فقط`, `License expired — grace period: ${lic.graceDaysLeft} day(s) left before read-only`) });
  if (lic.state === 'licensed' && lic.daysLeft != null && lic.daysLeft <= 30) lines.push({ kind: 'info', text: tr(`ينتهي الترخيص خلال ${lic.daysLeft} يوم`, `The license expires in ${lic.daysLeft} day(s)`) });
  if (lic.readOnly) lines.push({ kind: 'error', text: lic.state === 'clock'
    ? tr('ساعة الجهاز أقدم من آخر نشاط مسجّل: البرنامج للقراءة فقط. صحّح التاريخ والوقت.', 'The computer clock is earlier than the last recorded activity: read-only. Correct the date and time.')
    : tr('البرنامج للقراءة فقط: يمكنك العرض والتصدير والنسخ الاحتياطي. أدخل ترخيصًا من الإعدادات ← الترخيص.', 'Read-only: you can view, export and back up your data. Enter a license in Settings → License.') });
  if (admin && lic.devKey) lines.push({ kind: 'warn', text: tr('للمطوّرين: مفتاح الترخيص التجريبي مفعّل — لا تُصدر هذه النسخة للعملاء.', 'Developers: the development license key is active — do not ship this build.') });
  if (!lines.length) return null;
  return <div className="license-banner" role={lic.readOnly ? 'alert' : 'status'}>{lines.map((l, i) => <span key={i} className={`lb ${l.kind}`}>{l.text}</span>)}</div>;
}

/** Settings → License (administrator): status, this machine's code, activate from pasted text or a file. */
export function LicensePanel() {
  const { tr, notify } = useApp(); const act = useAct();
  const { data, error, loading, reload } = useLoad<LicenseStatus>(() => call('license:status'), []);
  const [text, setText] = useState('');
  const changed = () => { reload(); window.dispatchEvent(new Event('ledger:license-changed')); };
  const readFile = (f: File | undefined) => { if (!f) return; const r = new FileReader(); r.onload = () => setText(String(r.result ?? '')); r.readAsText(f); };
  const copy = async () => { try { await navigator.clipboard.writeText(data!.machineCode); notify(tr('تم النسخ', 'Copied'), 'ok'); } catch { notify(data!.machineCode, 'ok'); } };
  return <section><h2>{tr('الترخيص', 'License')}</h2>
    <Loading loading={loading} error={error}>{data && <>
      <p><span className={`pill ${data.readOnly ? 'draft' : 'posted'}`}>{stateText(tr, data)}</span></p>
      <div className="grid">
        <div><small className="muted">{tr('رمز هذا الجهاز', 'Machine code of this computer')}</small><div><code dir="ltr" data-testid="machine-code">{data.machineCode}</code> <Btn kind="ghost" onClick={() => void copy()}>{tr('نسخ', 'Copy')}</Btn></div>
          <small className="muted">{tr('أرسل هذا الرمز إلى المورّد ليصدر لك ترخيصًا لهذا الجهاز.', 'Send this code to your vendor to receive a license for this computer.')}</small></div>
        {data.customer && <div><small className="muted">{tr('العميل', 'Customer')}</small><div>{data.customer} · {data.tier}</div></div>}
        {data.state === 'trial' && <div><small className="muted">{tr('المتبقي من التجربة', 'Trial remaining')}</small><div>{data.trialDaysLeft} {tr('يوم', 'day(s)')}</div></div>}
        {data.licenseId && <div><small className="muted">{tr('الصلاحية', 'Valid until')}</small><div>{data.expires ?? tr('دائم', 'perpetual')}</div></div>}
        <div><small className="muted">{tr('الوحدات المشمولة', 'Included modules')}</small><div>{data.features === 'all' ? tr('كل الوحدات (تجربة)', 'All modules (trial)') : data.features.length ? data.features.join(', ') : tr('النواة فقط', 'Core only')}</div></div>
      </div>
      {data.problem && <p role="alert" className="error">{tr('الترخيص المخزّن غير مقبول: ', 'The stored license is not accepted: ')}{data.problem}</p>}
      <h3>{tr('تفعيل ترخيص', 'Activate a license')}</h3>
      <label className="field"><span>{tr('نص ملف الترخيص', 'License file text')}</span><textarea aria-label="License file text" dir="ltr" rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder="-----BEGIN ARABIC LEDGER LICENSE-----" /></label>
      <p><label>{tr('أو اختر الملف', 'Or choose the file')}: <input type="file" aria-label="License file" accept=".lic,.txt,text/plain" onChange={(e) => readFile(e.target.files?.[0])} /></label></p>
      <p><Btn kind="primary" disabled={text.trim().length < 40} onClick={async () => { const r = await act(() => call<LicenseStatus>('license:import', { text }), tr('تم تفعيل الترخيص', 'License activated')); if (r) { setText(''); changed(); } }}>{tr('تفعيل', 'Activate')}</Btn>
        {data.licenseId && <> <Btn kind="ghost" onClick={async () => { if (!confirm(tr('إزالة الترخيص؟ سيعود البرنامج إلى حالة التجربة.', 'Remove the license? The program goes back to the trial rules.'))) return; const r = await act(() => call('license:remove'), tr('أُزيل الترخيص', 'License removed')); if (r) changed(); }}>{tr('إزالة الترخيص', 'Remove license')}</Btn></>}</p>
    </>}</Loading>
  </section>;
}
