import { useEffect, useState } from 'react';

interface Info { mode: 'create' | 'unlock'; osAvailable: boolean }
interface Reply { ok: boolean; done?: boolean; recoveryCode?: string; error?: string }
const inv = (c: string, p?: unknown) => window.ledger.invoke<unknown>(c, p) as unknown as Promise<any>;

/** Shown before sign-in when the database needs a passphrase (or on first run when the OS has no secure key storage). */
export function UnlockPage() {
  const [info, setInfo] = useState<Info | null>(null);
  const [pass, setPass] = useState(''), [pass2, setPass2] = useState(''), [rec, setRec] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [err, setErr] = useState(''), [busy, setBusy] = useState(false), [code, setCode] = useState('');
  const [saved, setSaved] = useState(false);
  const a = document.documentElement.lang !== 'en';
  const tr = (x: string, y: string) => (a ? x : y);
  useEffect(() => { void inv('ledger:unlock:info').then(setInfo); }, []);
  if (!info) return null;

  const submit = async (useOs = false) => {
    setErr('');
    if (info.mode === 'create' && !useOs && pass !== pass2) { setErr(tr('عبارتا المرور غير متطابقتين', 'Passphrases do not match')); return; }
    setBusy(true);
    const r: Reply = await inv('ledger:unlock:submit', { passphrase: pass, recoveryCode: useRecovery ? rec : undefined, useOs });
    setBusy(false);
    if (!r.ok) setErr(r.error ?? 'Failed'); else if (r.recoveryCode) setCode(r.recoveryCode);
  };

  if (code) return (
    <div className="crash" dir={a ? 'rtl' : 'ltr'}>
      <h2>{tr('رمز الاسترداد', 'Recovery code')}</h2>
      <p>{tr('احفظ هذا الرمز في مكان آمن خارج هذا الجهاز. هو الطريقة الوحيدة لفتح البيانات إذا نسيت عبارة المرور، ولن يُعرض مرة أخرى.', 'Store this code somewhere safe, away from this computer. It is the only way to open your data if you forget the passphrase, and it will not be shown again.')}</p>
      <pre dir="ltr" style={{ fontSize: '1.3rem', textAlign: 'center' }}>{code}</pre>
      <label className="row"><input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> {tr('حفظت الرمز', 'I have saved it')}</label>
      <button className="btn primary" disabled={!saved} onClick={() => void inv('ledger:unlock:done')}>{tr('متابعة', 'Continue')}</button>
    </div>
  );
  const creating = info.mode === 'create';
  return (
    <div className="crash" dir={a ? 'rtl' : 'ltr'}>
      <h2>{creating ? tr('حماية البيانات', 'Protect your data') : tr('فتح قاعدة البيانات', 'Unlock your data')}</h2>
      <p className="muted">{creating ? tr('ستُشفّر البيانات على هذا الجهاز. اختر عبارة مرور قوية (10 أحرف على الأقل).', 'Your data is encrypted on this computer. Choose a strong passphrase (at least 10 characters).')
        : tr('أدخل عبارة المرور لفتح البيانات.', 'Enter your passphrase to open the data.')}</p>
      {useRecovery
        ? <input dir="ltr" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" value={rec} onChange={(e) => setRec(e.target.value)} />
        : <input type="password" dir="ltr" autoFocus placeholder={tr('عبارة المرور', 'Passphrase')} value={pass} onChange={(e) => setPass(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && !creating && void submit()} />}
      {creating && <input type="password" dir="ltr" placeholder={tr('أعد الإدخال', 'Repeat passphrase')} value={pass2} onChange={(e) => setPass2(e.target.value)} />}
      {err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}
      <div className="row">
        <button className="btn primary" disabled={busy} onClick={() => void submit()}>{creating ? tr('إنشاء', 'Create') : tr('فتح', 'Unlock')}</button>
        {creating && info.osAvailable && <button className="btn" disabled={busy} onClick={() => void submit(true)}>{tr('استخدم حماية النظام', 'Use OS protection instead')}</button>}
        {!creating && <button className="btn" onClick={() => setUseRecovery(!useRecovery)}>{useRecovery ? tr('عبارة المرور', 'Use passphrase') : tr('نسيت؟ رمز الاسترداد', 'Forgot? Recovery code')}</button>}
      </div>
    </div>
  );
}
