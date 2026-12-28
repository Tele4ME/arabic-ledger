import { useEffect, useState } from 'react';
import { call } from '../api';
import type { SessionUser } from '../../shared/types';
import type { Lang } from '../ui';

interface PinUser { id: number; displayName: string; role: string; locked: boolean }

/**
 * First run shows "create administrator" (there is no default account). Afterwards: if any staff member has a PIN, the quick sign-in
 * (tap your name, enter your PIN) is the default — for shared terminals — with a link to the normal username/password form, which
 * administrators and accountants always use.
 */
export function LoginPage({ lang, setLang, onLogin }: { lang: Lang; setLang: (l: Lang) => void; onLogin: (u: SessionUser) => void }) {
  const tr = (ar: string, en: string) => (lang === 'ar' ? ar : en);
  const [setup, setSetup] = useState<boolean | null>(null);
  const [f, setF] = useState({ username: '', displayName: '', password: '', confirm: '' });
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const [pinUsers, setPinUsers] = useState<PinUser[]>([]);
  const [mode, setMode] = useState<'pin' | 'password'>('password');
  const [sel, setSel] = useState<PinUser | null>(null); const [pin, setPin] = useState('');
  useEffect(() => {
    call<boolean>('auth:needsSetup').then(async (s) => {
      const list = s ? [] : await call<PinUser[]>('auth:pinUsers').catch(() => [] as PinUser[]);
      setPinUsers(list); if (list.length) setMode('pin');
      setSetup(s);                                              // last, so the first thing drawn is the final screen (no flash of the password form)
    }).catch((e: Error) => setErr(e.message));
  }, []);
  const finish = (u: SessionUser) => { setPin(''); onLogin(u); };
  const submit = async () => {
    setErr('');
    if (setup && f.password !== f.confirm) return setErr(tr('كلمتا المرور غير متطابقتين', 'Passwords do not match'));
    setBusy(true);
    try { finish(await call<SessionUser>(setup ? 'auth:setup' : 'auth:login', setup ? { username: f.username, displayName: f.displayName, password: f.password } : { username: f.username, password: f.password })); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const submitPin = async () => {
    if (!sel) return; setErr(''); setBusy(true);
    try { finish(await call<SessionUser>('auth:pinLogin', { userId: sel.id, pin })); }
    catch (e) { setErr((e as Error).message); setPin(''); call<PinUser[]>('auth:pinUsers').then(setPinUsers).catch(() => undefined); } finally { setBusy(false); }
  };
  const langBtn = <button type="button" className="btn ghost" onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')}>{lang === 'ar' ? 'English' : 'العربية'}</button>;
  if (setup === null) return <div className="login"><p className="muted">{err || '…'}</p></div>;

  if (!setup && mode === 'pin') return <div className="login"><div className="card">
    <h1>{tr('دفتر الأستاذ', 'Arabic Ledger')}</h1>
    {!sel ? <>
      <p className="muted">{tr('اختر اسمك', 'Tap your name')}</p>
      <div className="pin-tiles">{pinUsers.map((u) => <button key={u.id} className="btn" disabled={u.locked} onClick={() => { setSel(u); setPin(''); setErr(''); }}>
        <b>{u.displayName}</b><small>{u.locked ? tr('مقفل مؤقتًا', 'Temporarily locked') : u.role}</small></button>)}</div>
    </> : <form onSubmit={(e) => { e.preventDefault(); void submitPin(); }}>
      <p className="muted">{tr('مرحبًا', 'Hello')} <b>{sel.displayName}</b> — {tr('أدخل الرقم السري', 'enter your PIN')}</p>
      <label className="field"><span>PIN</span><input dir="ltr" type="password" inputMode="numeric" autoComplete="off" autoFocus maxLength={6} value={pin} aria-label="PIN" onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))} /></label>
      <div className="pin-dots" aria-hidden="true">{'•'.repeat(pin.length)}</div>
      <div className="pin-pad">{['1', '2', '3', '4', '5', '6', '7', '8', '9', '⌫', '0', '✓'].map((k) => <button key={k} type="button" className={`btn ${k === '✓' ? 'primary' : ''}`} aria-label={k === '⌫' ? tr('حذف', 'Delete') : k === '✓' ? tr('دخول', 'Sign in') : k}
        onClick={() => (k === '⌫' ? setPin(pin.slice(0, -1)) : k === '✓' ? void submitPin() : setPin((pin + k).slice(0, 6)))}>{k}</button>)}</div>
      {err && <p role="alert" className="error">{err}</p>}
      <button className="btn primary" disabled={busy || pin.length < 4} type="submit">{tr('دخول', 'Sign in')}</button>
      <button type="button" className="btn ghost" onClick={() => { setSel(null); setErr(''); setPin(''); }}>{tr('تغيير المستخدم', 'Not you?')}</button>
    </form>}
    {!sel && err && <p role="alert" className="error">{err}</p>}
    <button type="button" className="btn ghost" onClick={() => { setMode('password'); setErr(''); }}>{tr('الدخول بالاسم وكلمة المرور', 'Sign in with username and password')}</button>
    {langBtn}
  </div></div>;

  return <div className="login"><form className="card" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
    <h1>{tr('دفتر الأستاذ', 'Arabic Ledger')}</h1>
    <p className="muted">{setup ? tr('مرحبًا! أنشئ حساب المدير الأول لبدء الاستخدام.', 'Welcome! Create the first administrator account to begin.') : tr('سجّل الدخول للمتابعة', 'Sign in to continue')}</p>
    <label className="field"><span>{tr('اسم المستخدم', 'Username')}</span><input dir="ltr" autoFocus autoComplete="username" value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} /></label>
    {setup && <label className="field"><span>{tr('الاسم الظاهر', 'Display name')}</span><input value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} /></label>}
    <label className="field"><span>{tr('كلمة المرور', 'Password')}</span><input dir="ltr" type="password" autoComplete={setup ? 'new-password' : 'current-password'} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></label>
    {setup && <label className="field"><span>{tr('تأكيد كلمة المرور', 'Confirm password')}</span><input dir="ltr" type="password" autoComplete="new-password" value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} /></label>}
    {setup && <p className="muted small">{tr('8 أحرف على الأقل. لا يمكن استرجاع كلمة المرور، احتفظ بها في مكان آمن.', 'At least 8 characters. Passwords cannot be recovered — keep it somewhere safe.')}</p>}
    {err && <p role="alert" className="error">{err}</p>}
    <button className="btn primary" disabled={busy} type="submit">{setup ? tr('إنشاء وبدء', 'Create & start') : tr('دخول', 'Sign in')}</button>
    {!setup && pinUsers.length > 0 && <button type="button" className="btn ghost" onClick={() => { setMode('pin'); setSel(null); setErr(''); }}>{tr('دخول سريع بالرقم السري', 'Quick sign-in with PIN')}</button>}
    {langBtn}
  </form></div>;
}
