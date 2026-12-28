import { useState } from 'react';
import { call } from '../api';
import { Btn, useAct, useApp } from '../ui';

interface Info { version: string; current: string; file: string; size: number; released: string; notes: { ar?: string; en?: string } }

/** Settings → Update (administrator): offline update from a signed package on a USB stick. */
export function UpdatePanel() {
  const { tr, lang } = useApp(); const act = useAct();
  const [path, setPath] = useState(''), [info, setInfo] = useState<Info | null>(null), [err, setErr] = useState(''), [done, setDone] = useState('');
  const pick = async () => {
    const p = await act(() => call<string | null>('update:pick')); if (!p) return;
    setPath(p); setInfo(null); setErr(''); setDone('');
    try { setInfo(await call<Info>('update:inspect', { path: p })); } catch (e) { setErr((e as Error).message); }
  };
  const apply = async () => {
    const r = await act(() => call<{ version: string; backupPath: string; started: boolean; revealed: boolean }>('update:apply', { path }));
    if (r) setDone(r.started ? tr('بدأ المثبّت وسيُغلق البرنامج الآن.', 'The installer started; the program is closing.') : tr(`النسخة الاحتياطية جاهزة. شغّل المثبّت يدوياً (${r.version}).`, `Safety backup done. Run the installer yourself (${r.version}).`));
  };
  const notes = info?.notes[lang] || info?.notes.en || info?.notes.ar;
  return <section><h2>{tr('تحديث البرنامج', 'Program update')}</h2>
    <p className="muted">{tr('التحديث دون إنترنت: ضع ملف التحديث (.alupdate) والمثبّت في نفس المجلد على قرص USB ثم اخترهما هنا.', 'Offline update: put the update file (.alupdate) and the installer in the same folder on a USB stick, then choose it here.')}</p>
    <p><Btn onClick={() => void pick()}>{tr('اختيار ملف التحديث…', 'Choose update file…')}</Btn> <code dir="ltr">{path || '—'}</code></p>
    {err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}
    {info && <>
      <table className="table"><tbody>
        <tr><th>{tr('الإصدار الحالي', 'Installed version')}</th><td dir="ltr">{info.current}</td></tr>
        <tr><th>{tr('الإصدار الجديد', 'New version')}</th><td dir="ltr"><b>{info.version}</b> ({info.released})</td></tr>
        <tr><th>{tr('المثبّت', 'Installer')}</th><td dir="ltr">{info.file} · {(info.size / 1048576).toFixed(1)} MB</td></tr>
        <tr><th>{tr('التوقيع والبصمة', 'Signature & checksum')}</th><td><span className="pill posted">{tr('سليم', 'Verified')}</span></td></tr>
        {notes && <tr><th>{tr('الملاحظات', 'Notes')}</th><td>{notes}</td></tr>}
      </tbody></table>
      <p className="muted small">{tr('قبل البدء تُؤخذ نسخة احتياطية تلقائياً (إن فشلت يتوقف التحديث). بياناتك لا تُحذف أبداً بالتحديث.', 'A safety backup is made first (if it fails, the update stops). Your data is never deleted by an update.')}</p>
      <p><Btn kind="primary" onClick={() => void apply()}>{tr(`تحديث إلى ${info.version}`, `Update to ${info.version}`)}</Btn></p>
    </>}
    {done && <p className="ok-card card">{done}</p>}
  </section>;
}
