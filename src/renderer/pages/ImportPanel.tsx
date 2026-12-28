import { useEffect, useState } from 'react';
import { call } from '../api';
import { Btn, Field, TextInput, useAct, useApp } from '../ui';

type Kind = 'accounts' | 'contacts' | 'items' | 'openingBalances';
interface FieldDef { key: string; ar: string; en: string; required?: boolean }
interface Session { id: string; fileName: string; sheet?: string; headers: string[]; rowCount: number; preview: string[][]; mapping: Record<string, number | null> }
interface Issue { row: number; field?: string; message: string }
interface Report { totalRows: number; created: number; skipped: number; failed: number; errors: Issue[]; warnings: Issue[]; sample: { row: number; summary: string }[]; committed: boolean; note?: string; entryNo?: string | null; errorCsv: string }
interface Opts { skipInvalid: boolean; date: string; offsetAccountCode: string; allowSecondOpening: boolean }

const KINDS: { key: Kind; ar: string; en: string; hint: [string, string] }[] = [
  { key: 'accounts', ar: 'دليل الحسابات', en: 'Chart of accounts', hint: ['استورد هذا أولاً. الحسابات الأب تُنشأ قبل أبنائها تلقائياً.', 'Import this first. Parents are created before their children automatically.'] },
  { key: 'contacts', ar: 'العملاء والموردون', en: 'Customers & suppliers', hint: ['الأسماء المكررة بالرمز تُتخطى. الأرصدة المستحقة لا تُستورد هنا (انظر الأرصدة الافتتاحية).', 'Existing codes are skipped. Amounts owed are not imported here (see opening balances).'] },
  { key: 'items', ar: 'الأصناف والمخزون الافتتاحي', en: 'Items & opening stock', hint: ['إن وُجدت كمية افتتاحية فستُسجَّل بقيد مخزون مقابل حساب حقوق ملكية تختاره.', 'Opening quantities are booked as one stock entry against an equity account you choose.'] },
  { key: 'openingBalances', ar: 'الأرصدة الافتتاحية', en: 'Opening balances', hint: ['ميزان مراجعة: مدين/دائن لكل حساب. يجب أن يتوازن، ويُنشأ قيد افتتاحي واحد.', 'A trial balance: debit/credit per account. It must balance; one opening entry is posted.'] }
];

/** Settings → Import (CSV / Excel): type → file → column mapping → preview with all problems → commit. */
export function ImportPanel() {
  const { tr, lang } = useApp(); const act = useAct();
  const [kind, setKind] = useState<Kind>('accounts');
  const [fields, setFields] = useState<FieldDef[]>([]);
  const [ses, setSes] = useState<Session | null>(null);
  const [map, setMap] = useState<Record<string, number | null>>({});
  const [o, setO] = useState<Opts>({ skipInvalid: false, date: '', offsetAccountCode: '', allowSecondOpening: false });
  const [rep, setRep] = useState<Report | null>(null);
  const [done, setDone] = useState<Report | null>(null);
  useEffect(() => { void call<FieldDef[]>('import:fields', { kind }).then(setFields).catch(() => setFields([])); }, [kind]);
  const reset = () => { if (ses) void call('import:close', { id: ses.id }).catch(() => undefined); setSes(null); setRep(null); setDone(null); };
  const options = () => ({ skipInvalid: o.skipInvalid, ...(o.date ? { date: o.date } : {}), ...(o.offsetAccountCode ? { offsetAccountCode: o.offsetAccountCode } : {}), ...(o.allowSecondOpening ? { allowSecondOpening: true } : {}) });
  const download = (name: string, text: string) => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' })); a.download = name; a.click(); URL.revokeObjectURL(a.href); };
  const template = async (l: 'ar' | 'en') => { const t = await act(() => call<string>('import:template', { kind, lang: l })); if (t) download(`template-${kind}-${l}.csv`, t); };
  const choose = async () => {
    const r = await act(() => call<Session | null>('import:start', { kind })); if (!r) return;
    setSes(r); setMap(r.mapping); setRep(null); setDone(null);
  };
  const preview = async (m = map) => { if (!ses) return; const r = await act(() => call<Report>('import:preview', { id: ses.id, mapping: m, options: options() })); if (r) setRep(r); };
  const commit = async () => {
    if (!ses) return;
    const r = await act(() => call<Report>('import:commit', { id: ses.id, mapping: map, options: options() }));
    if (r) { if (r.committed) { setDone(r); setSes(null); setRep(null); } else setRep(r); }
  };
  const k = KINDS.find((x) => x.key === kind)!;
  const label = (f: FieldDef) => (lang === 'ar' ? f.ar : f.en) + (f.required ? ' *' : '');
  const canCommit = !!rep && !rep.committed && rep.created > 0 && (rep.failed === 0 || o.skipInvalid) && !rep.errors.some((e) => e.row <= 1);

  return <section><h2>{tr('استيراد بيانات من CSV / Excel', 'Import data from CSV / Excel')}</h2>
    <div role="tablist" className="tabs">{KINDS.map((x) => <button key={x.key} role="tab" aria-selected={kind === x.key} className={kind === x.key ? 'active' : ''} onClick={() => { reset(); setKind(x.key); }}>{lang === 'ar' ? x.ar : x.en}</button>)}</div>
    <p className="muted">{tr(k.hint[0], k.hint[1])}</p>
    {done && <div className="card ok-card" role="status">
      <b>{tr('تم الاستيراد', 'Import complete')}</b>: {tr(`أُنشئ ${done.created}، تُخطّي ${done.skipped}، رُفض ${done.failed}`, `${done.created} created, ${done.skipped} skipped, ${done.failed} rejected`)}{done.entryNo ? ` · ${tr('القيد', 'Entry')} ${done.entryNo}` : ''}
      {done.errors.length > 0 && <> · <Btn kind="ghost" onClick={() => download('import-errors.csv', done.errorCsv)}>{tr('تنزيل تقرير الأخطاء', 'Download error report')}</Btn></>}
    </div>}
    {!ses && <p>
      <Btn kind="primary" onClick={() => void choose()}>{tr('اختيار ملف…', 'Choose file…')}</Btn>{' '}
      <Btn kind="ghost" onClick={() => void template('ar')}>{tr('قالب عربي', 'Arabic template')}</Btn>{' '}
      <Btn kind="ghost" onClick={() => void template('en')}>{tr('قالب إنجليزي', 'English template')}</Btn>
      <span className="muted small"> {tr('الملفات المدعومة: .csv و .xlsx (حتى 25 ميغابايت)', 'Supported: .csv and .xlsx (up to 25 MB)')}</span></p>}
    {ses && <>
      <p><b dir="ltr">{ses.fileName}</b>{ses.sheet ? ` · ${ses.sheet}` : ''} · {tr(`${ses.rowCount} سطر`, `${ses.rowCount} rows`)} <Btn kind="ghost" onClick={reset}>{tr('إلغاء', 'Cancel')}</Btn></p>
      <h3>{tr('1) مطابقة الأعمدة', '1) Match columns')}</h3>
      <div className="grid-form">{fields.map((f) => <Field key={f.key} label={label(f)}>
        <select value={map[f.key] ?? ''} onChange={(e) => { const m = { ...map, [f.key]: e.target.value === '' ? null : Number(e.target.value) }; setMap(m); setRep(null); }} aria-label={label(f)}>
          <option value="">{tr('— غير مستورد —', '— not imported —')}</option>
          {ses.headers.map((h, i) => <option key={i} value={i}>{h}</option>)}
        </select></Field>)}</div>
      <details><summary>{tr('معاينة أول الأسطر', 'First rows of the file')}</summary>
        <div style={{ overflowX: 'auto' }}><table className="table" dir="auto"><thead><tr>{ses.headers.map((h, i) => <th key={i}>{h}</th>)}</tr></thead><tbody>{ses.preview.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody></table></div></details>
      <h3>{tr('2) خيارات', '2) Options')}</h3>
      <div className="grid-form">
        <label><input type="checkbox" checked={o.skipInvalid} onChange={(e) => { setO({ ...o, skipInvalid: e.target.checked }); setRep(null); }} /> {tr('تجاهل الأسطر الخاطئة واستيراد السليم منها', 'Skip invalid rows and import the valid ones')}</label>
        {(kind === 'items' || kind === 'openingBalances') && <TextInput label={tr('تاريخ القيد (اختياري)', 'Entry date (optional)')} ltr value={o.date} placeholder="YYYY-MM-DD" onChange={(v) => { setO({ ...o, date: v }); setRep(null); }} />}
        {kind === 'items' && <TextInput label={tr('رقم حساب حقوق الملكية للمخزون الافتتاحي', 'Equity account code for opening stock')} ltr value={o.offsetAccountCode} onChange={(v) => { setO({ ...o, offsetAccountCode: v }); setRep(null); }} />}
        {kind === 'openingBalances' && <label><input type="checkbox" checked={o.allowSecondOpening} onChange={(e) => { setO({ ...o, allowSecondOpening: e.target.checked }); setRep(null); }} /> {tr('السماح بقيد افتتاحي ثانٍ', 'Allow a second opening entry')}</label>}
      </div>
      <p><Btn onClick={() => void preview()}>{tr('3) فحص ومعاينة (بدون حفظ)', '3) Check & preview (nothing saved)')}</Btn></p>
    </>}
    {ses && rep && <div className="card" role="status">
      <p><b>{tr('نتيجة الفحص', 'Check result')}</b>: {tr(`${rep.totalRows} سطر — سليم ${rep.created}، متخطى ${rep.skipped}، به أخطاء ${rep.failed}`, `${rep.totalRows} rows — ${rep.created} valid, ${rep.skipped} skipped, ${rep.failed} with errors`)}</p>
      {rep.note && <p className="muted">{rep.note}</p>}
      {rep.sample.length > 0 && <ul className="small" dir="auto">{rep.sample.map((s) => <li key={s.row}>{tr('سطر', 'Row')} {s.row}: {s.summary}</li>)}</ul>}
      {rep.errors.length > 0 && <><p style={{ color: 'var(--bad)' }}><b>{tr('أخطاء', 'Errors')} ({rep.errors.length})</b> <Btn kind="ghost" onClick={() => download('import-errors.csv', rep.errorCsv)}>{tr('تنزيل التقرير', 'Download report')}</Btn></p>
        <ul className="small" dir="auto" role="alert">{rep.errors.slice(0, 50).map((e, i) => <li key={i}>{e.row > 1 ? `${tr('سطر', 'Row')} ${e.row}` : tr('الملف', 'File')}{e.field ? ` [${e.field}]` : ''}: {e.message}</li>)}{rep.errors.length > 50 && <li>…</li>}</ul></>}
      {rep.warnings.length > 0 && <details><summary>{tr('تنبيهات', 'Warnings')} ({rep.warnings.length})</summary><ul className="small" dir="auto">{rep.warnings.slice(0, 100).map((e, i) => <li key={i}>{tr('سطر', 'Row')} {e.row}: {e.message}</li>)}</ul></details>}
      <p><Btn kind="primary" disabled={!canCommit} onClick={() => void commit()}>{tr(`4) استيراد ${rep.created} سجل`, `4) Import ${rep.created} records`)}</Btn>
        {!canCommit && rep.failed > 0 && !o.skipInvalid && <span className="muted small"> {tr('صحّح الملف أو فعّل تجاهل الأسطر الخاطئة', 'Fix the file or tick "skip invalid rows"')}</span>}</p>
    </div>}
  </section>;
}
