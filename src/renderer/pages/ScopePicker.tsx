import { useState } from 'react';
import { call } from '../api';
import type { SessionScope, SessionUser } from '../../shared/types';

/** Shown after sign-in when the user may work in more than one company/branch. The choice is validated again in the main process. */
export function ScopePicker({ lang, options, onPicked, onCancel }: { lang: 'ar' | 'en'; options: SessionScope[]; onPicked: (u: SessionUser) => void; onCancel: () => void }) {
  const tr = (a: string, e: string) => (lang === 'ar' ? a : e);
  const [err, setErr] = useState('');
  const pick = async (s: SessionScope) => {
    try { onPicked(await call<SessionUser>('auth:selectScope', { companyId: s.companyId, branchId: s.branchId })); }
    catch (e) { setErr((e as Error).message); }
  };
  return (
    <div className="crash" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      <h2>{tr('اختر الفرع', 'Choose a branch')}</h2>
      <div className="grid">{options.map((s) => <button key={s.branchId} className="btn" onClick={() => void pick(s)}><b>{s.branchName}</b><small className="muted"> · {s.companyName}</small></button>)}</div>
      {err && <p role="alert" className="error">{err}</p>}
      <button className="btn ghost" onClick={onCancel}>{tr('رجوع', 'Back')}</button>
    </div>
  );
}
