import { useCallback, useEffect, useState } from 'react';
import { call } from '../api';
import { useApp } from '../ui';

interface Status { encrypted: boolean; mode: 'os' | 'passphrase'; hasRecovery: boolean; osAvailable: boolean }

/** Settings → database protection. Admin only (the channels are admin-only in the main process too). */
export function SecurityPanel() {
  const { tr, notify } = useApp();
  const [s, setS] = useState<Status | null>(null);
  const [p1, setP1] = useState(''), [p2, setP2] = useState(''), [code, setCode] = useState('');
  const [cur, setCur] = useState(''), [nw, setNw] = useState(''), [acked, setAcked] = useState(false);
  const load = useCallback(() => { void call<Status>('security:status').then(setS).catch(() => setS(null)); }, []);
  useEffect(load, [load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); notify(ok); load(); } catch (e) { notify((e as Error).message, 'error'); } };
  if (!s) return null;
  return (
    <section className="card">
      <h3>{tr('حماية قاعدة البيانات', 'Database protection')}</h3>
      <p>{s.encrypted ? tr('البيانات مشفّرة على القرص.', 'Data is encrypted on disk.') : tr('البيانات غير مشفّرة.', 'Data is NOT encrypted.')} · {s.mode === 'passphrase' ? tr('تُفتح بعبارة مرور', 'Opened with a passphrase') : tr('تُفتح تلقائياً بحساب النظام', 'Opened automatically by your OS account')}</p>
      {s.mode === 'os' && <>
        <p className="muted small">{tr('على الأجهزة المشتركة استخدم عبارة مرور حتى لا يتمكن مستخدم آخر لنفس الحساب من فتح البيانات.', 'On shared computers use a passphrase so anyone using this OS account cannot open the data.')}</p>
        <div className="grid">
          <input type="password" dir="ltr" placeholder={tr('عبارة مرور جديدة', 'New passphrase')} value={p1} onChange={(e) => setP1(e.target.value)} />
          <input type="password" dir="ltr" placeholder={tr('أعد الإدخال', 'Repeat')} value={p2} onChange={(e) => setP2(e.target.value)} />
        </div>
        <button className="btn primary" disabled={!p1 || p1 !== p2} onClick={() => void run(async () => { const r = await call<{ recoveryCode: string | null }>('security:enablePassphrase', { passphrase: p1 }); setP1(''); setP2(''); if (r.recoveryCode) { setCode(r.recoveryCode); setAcked(false); } }, tr('تم التفعيل', 'Passphrase enabled'))}>{tr('تفعيل عبارة المرور', 'Enable passphrase')}</button>
      </>}
      {s.mode === 'passphrase' && <>
        <div className="grid">
          <input type="password" dir="ltr" placeholder={tr('العبارة الحالية', 'Current passphrase')} value={cur} onChange={(e) => setCur(e.target.value)} />
          <input type="password" dir="ltr" placeholder={tr('العبارة الجديدة (10 أحرف+)', 'New passphrase (10+ characters)')} value={nw} onChange={(e) => setNw(e.target.value)} />
        </div>
        <button className="btn" disabled={!cur || nw.length < 10} onClick={() => void run(async () => { await call('security:changePassphrase', { current: cur, next: nw }); setCur(''); setNw(''); }, tr('تم تغيير العبارة', 'Passphrase changed'))}>{tr('تغيير عبارة المرور', 'Change passphrase')}</button>
      </>}
      {s.mode === 'passphrase' && s.osAvailable && <button className="btn" onClick={() => void run(() => call('security:disablePassphrase'), tr('تم', 'Done'))}>{tr('العودة إلى حماية النظام', 'Switch back to OS protection')}</button>}
      <hr />
      <p>{s.hasRecovery ? tr('يوجد رمز استرداد.', 'A recovery code exists.') : tr('لا يوجد رمز استرداد.', 'No recovery code yet.')}</p>
      <button className="btn" onClick={() => void run(async () => setCode((await call<{ code: string }>('security:recoveryCode')).code), tr('أُنشئ رمز جديد', 'New code created'))}>{s.hasRecovery ? tr('إنشاء رمز جديد (يلغي القديم)', 'Create new code (replaces old)') : tr('إنشاء رمز استرداد', 'Create recovery code')}</button>
      {code && <pre dir="ltr" style={{ fontSize: '1.2rem' }}>{code}</pre>}
      {code && <p className="muted small">{tr('احفظه الآن خارج هذا الجهاز — لن يظهر مرة أخرى.', 'Save it now, away from this computer — it will not be shown again.')}</p>}
      {code && <label className="row"><input type="checkbox" checked={acked} onChange={(e) => setAcked(e.target.checked)} /> {tr('حفظت الرمز في مكان آمن', 'I have saved the code somewhere safe')}</label>}
      {code && <button className="btn primary" disabled={!acked} onClick={() => { setCode(''); setAcked(false); }}>{tr('تم', 'Done')}</button>}
    </section>
  );
}
