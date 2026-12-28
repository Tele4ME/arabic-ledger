import { useCallback, useEffect, useState } from 'react';
import { call } from '../api';
import { Btn, Loading, Modal, Table, TextInput, useAct, useApp, useLoad, type Row } from '../ui';

interface Status { dir: string; target: { ok: boolean; problem?: string; removable: boolean; message: string }; lastBackupAt: string | null; daysSince: number | null; overdue: boolean; lastError: string | null; keep: number; auto: boolean }
interface Info { fileName: string; sizeBytes: number; fileDate: string; company: string; lastActivityAt: string | null; lastEntryDate: string | null; entries: number; accounts: number; auditEntries: number; auditValid: boolean; protection: string }

/** One line above the work area when no backup was made for 7 days, or the last one failed (e.g. the USB drive was not plugged in). */
export function BackupReminder() {
  const { tr } = useApp();
  const [s, setS] = useState<Status | null>(null);
  const load = useCallback(() => { call<Status>('backup:status').then(setS).catch(() => setS(null)); }, []);
  useEffect(() => { load(); const t = setInterval(load, 600_000); window.addEventListener('ledger:backup-changed', load); return () => { clearInterval(t); window.removeEventListener('ledger:backup-changed', load); }; }, [load]);
  if (!s || (!s.overdue && !s.lastError)) return null;
  const text = s.lastError && !s.target.ok ? tr(`فشل النسخ الاحتياطي: ${s.target.message}`, `Backup failed: ${s.target.message}`)
    : s.daysSince === null ? tr('لم يُؤخذ أي نسخ احتياطي بعد. افتح الإعدادات ← النسخ الاحتياطي.', 'No backup has been made yet. Open Settings → Backup.')
      : tr(`آخر نسخ احتياطي قبل ${s.daysSince} يوم. افتح الإعدادات ← النسخ الاحتياطي.`, `Last backup was ${s.daysSince} days ago. Open Settings → Backup.`);
  return <div className="license-banner" role="status"><span className="lb warn">{text}</span></div>;
}

/** Settings → Backup: folder / USB with a live "is it plugged in" check, retention, automatic backups, backup now, list, and the restore wizard. */
export function BackupPanel({ admin }: { admin: boolean }) {
  const { tr } = useApp(); const act = useAct();
  const st = useLoad<Status>(() => call('backup:status'), []);
  const list = useLoad<Row[]>(() => call('backup:list'), []);
  const [pw, setPw] = useState(''), [keep, setKeep] = useState(''), [wiz, setWiz] = useState(false);
  const refresh = () => { st.reload(); list.reload(); window.dispatchEvent(new Event('ledger:backup-changed')); };
  const s = st.data;
  return <section><h2>{tr('النسخ الاحتياطي والاستعادة', 'Backup & restore')}</h2>
    <Loading loading={st.loading} error={st.error}>{s && <>
      <p className="muted">{tr('المجلد', 'Folder')}: <code dir="ltr">{s.dir}</code> {s.target.ok ? <span className="pill posted">{s.target.removable ? tr('قرص خارجي متصل', 'External drive connected') : tr('جاهز', 'Ready')}</span> : <span className="pill draft">{s.target.message}</span>}</p>
      <p>{s.lastBackupAt ? tr(`آخر نسخة: ${s.lastBackupAt.slice(0, 16).replace('T', ' ')} (قبل ${s.daysSince} يوم)`, `Last backup: ${s.lastBackupAt.slice(0, 16).replace('T', ' ')} (${s.daysSince} day(s) ago)`) : tr('لا توجد نسخة بعد', 'No backup yet')}{s.lastError && <span className="pill draft"> {s.lastError}</span>}</p>
      <div className="filters">
        {admin && <Btn onClick={async () => { const p = await act(() => call<string | null>('system:pickFolder')); if (p) { await act(() => call('settings:set', { values: { backup_dir: p } })); refresh(); } }}>{tr('اختيار مجلد / قرص USB', 'Choose folder / USB drive')}</Btn>}
        <Btn onClick={refresh}>{tr('إعادة فحص القرص', 'Re-check drive')}</Btn>
        <TextInput label={tr('كلمة مرور للتشفير (اختياري، 8+ أحرف)', 'Encryption password (optional, 8+ chars)')} type="password" value={pw} onChange={setPw} ltr />
        <Btn kind="primary" disabled={!s.target.ok} onClick={async () => { const r = await act(() => call('backup:run', { password: pw || undefined }), tr('تم إنشاء النسخة', 'Backup created')); if (r) refresh(); }}>{tr('نسخ احتياطي الآن', 'Back up now')}</Btn>
      </div>
      {admin && <div className="filters">
        <TextInput label={tr('عدد النسخ المحتفظ بها', 'Backups to keep')} value={keep || String(s.keep)} onChange={setKeep} ltr />
        <Btn onClick={async () => { await act(() => call('settings:set', { values: { backup_keep: keep || String(s.keep) } }), tr('تم الحفظ', 'Saved')); refresh(); }}>{tr('حفظ', 'Save')}</Btn>
        <label className="row"><input type="checkbox" checked={s.auto} onChange={async (e) => { await act(() => call('settings:set', { values: { backup_auto: e.target.checked ? '1' : '0' } })); refresh(); }} /> {tr('نسخ تلقائي يومي', 'Automatic daily backup')}</label>
      </div>}
      <p className="muted small">{tr('تُحفظ بجانب كل نسخة نسخة محمولة من مفتاح البيانات (بدون مفتاح هذا الجهاز): للاستعادة على جهاز آخر تحتاج رمز الاسترداد أو نسخة محمية بكلمة مرور.', 'A portable copy of the data key (without this computer\'s slot) is saved next to every backup. To restore on another computer you need the recovery code, or a password-protected backup.')}</p>
    </>}</Loading>
    <Loading loading={list.loading} error={list.error}><Table rows={list.data ?? []} cols={[{ key: 'name', label: tr('الملف', 'File') }, { key: 'sizeBytes', label: tr('الحجم', 'Size'), num: true, render: (r) => `${(r.sizeBytes / 1024).toFixed(0)} KB` }, { key: 'encrypted', label: tr('كلمة مرور', 'Password'), render: (r) => (r.encrypted ? '🔒' : '') },
      { key: 'a', label: '', render: (r) => admin ? <Btn kind="danger" onClick={() => setWiz(true)}>{tr('استعادة…', 'Restore…')}</Btn> : null }]} /></Loading>
    {admin && <p><Btn kind="danger" onClick={() => setWiz(true)}>{tr('معالج الاستعادة', 'Restore wizard')}</Btn></p>}
    {wiz && <RestoreWizard onClose={() => setWiz(false)} />}
  </section>;
}

/** pick file → verify (decrypt / key) → show what is in it → confirm → safety copy → restore → the program restarts. */
function RestoreWizard({ onClose }: { onClose: () => void }) {
  const { tr } = useApp(); const act = useAct();
  const [path, setPath] = useState(''), [password, setPassword] = useState(''), [rec, setRec] = useState('');
  const [info, setInfo] = useState<Info | null>(null), [err, setErr] = useState('');
  const pick = async () => { const p = await act(() => call<string | null>('backup:pick')); if (p) { setPath(p); setInfo(null); setErr(''); } };
  const verify = async () => {
    setErr(''); setInfo(null);
    try { setInfo(await call<Info>('backup:inspect', { path, password: password || undefined, recoveryCode: rec || undefined })); } catch (e) { setErr((e as Error).message); }
  };
  const restore = async () => { await act(() => call('backup:restore', { path, password: password || undefined, recoveryCode: rec || undefined }), tr('جارٍ إعادة التشغيل…', 'Restarting…')); };
  const mb = (n: number) => `${(n / 1048576).toFixed(n > 1048576 ? 1 : 2)} MB`;
  return <Modal title={tr('استعادة نسخة احتياطية', 'Restore a backup')} onClose={onClose}>
    <p><b>1.</b> {tr('اختر ملف النسخة', 'Choose the backup file')}: <Btn onClick={() => void pick()}>{tr('استعراض…', 'Browse…')}</Btn> <code dir="ltr">{path || '—'}</code></p>
    {path && <div className="grid">
      {path.endsWith('.enc') && <TextInput label={tr('كلمة مرور النسخة', 'Backup password')} type="password" value={password} onChange={setPassword} ltr />}
      <TextInput label={tr('رمز الاسترداد (إن كانت النسخة من جهاز آخر)', 'Recovery code (if the backup is from another computer)')} value={rec} onChange={setRec} ltr />
    </div>}
    {path && <p><b>2.</b> <Btn kind="primary" onClick={() => void verify()}>{tr('تحقق من النسخة', 'Verify the backup')}</Btn></p>}
    {err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}
    {info && <>
      <table className="table"><tbody>
        <tr><th>{tr('الشركة', 'Company')}</th><td>{info.company || '—'}</td></tr>
        <tr><th>{tr('تاريخ الملف', 'File date')}</th><td dir="ltr">{info.fileDate.slice(0, 16).replace('T', ' ')}</td></tr>
        <tr><th>{tr('آخر نشاط', 'Last activity')}</th><td dir="ltr">{info.lastActivityAt?.slice(0, 16).replace('T', ' ') ?? '—'}</td></tr>
        <tr><th>{tr('آخر قيد', 'Latest entry date')}</th><td dir="ltr">{info.lastEntryDate ?? '—'}</td></tr>
        <tr><th>{tr('القيود / الحسابات', 'Entries / accounts')}</th><td>{info.entries} / {info.accounts}</td></tr>
        <tr><th>{tr('الحجم', 'Size')}</th><td>{mb(info.sizeBytes)}</td></tr>
        <tr><th>{tr('سلامة سجل التدقيق', 'Audit chain')}</th><td>{info.auditValid ? <span className="pill posted">{tr(`سليم (${info.auditEntries})`, `Intact (${info.auditEntries})`)}</span> : <span className="pill draft">{tr('تالف!', 'BROKEN')}</span>}</td></tr>
      </tbody></table>
      <p className="muted small">{tr('قبل الاستبدال تُحفظ نسخة أمان من بياناتك الحالية بجانب ملف القاعدة، ثم يُعاد تشغيل البرنامج.', 'Before replacing, a safety copy of your current data is kept next to the database file; then the program restarts.')}</p>
      <p><b>3.</b> <Btn kind="danger" onClick={() => void restore()}>{tr('استبدال البيانات الحالية بهذه النسخة', 'Replace current data with this backup')}</Btn></p>
    </>}
  </Modal>;
}
