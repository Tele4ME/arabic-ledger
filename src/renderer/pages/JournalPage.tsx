import { hasCap } from '../../shared/access';
import { useMemo, useState } from 'react';
import { call } from '../api';
import { toDecimalString } from '../../shared/money';
import { JournalGrid } from '../grid/JournalGrid';
import { ensureTrailingBlank, lineErrors, toPayload, totals, label as accLabel, type Line } from '../grid/gridModel';
import { Btn, Loading, Modal, Status, Table, TextInput, SelectInput, today, useAct, useApp, useLoad, type Row, useCall } from '../ui';


export function JournalPage() {
  const { tr, money, user } = useApp(); const act = useAct();
  const canWrite = hasCap(user, 'journal.write');
  const [f, setF] = useState({ status: '', from: '', to: '', search: '' });
  const { data, error, loading, reload } = useLoad<{ rows: Row[]; total: number }>(() => call('journal:list', { ...Object.fromEntries(Object.entries(f).filter(([, v]) => v)), limit: 200 }), [JSON.stringify(f)]);
  const accounts = useCall<Row[]>('accounts:list');
  const [form, setForm] = useState<{ id?: string } | null>(null);
  const [view, setView] = useState<Row | null>(null);
  const accById = useMemo(() => new Map((accounts.data ?? []).map((a) => [a.id, a])), [accounts.data]);
  const open = async (id: string) => { const e = await act(() => call('journal:get', { id })); if (e) setView(e); };
  return <section>
    <div className="bar"><h2>{tr('قيود اليومية', 'Journal entries')}</h2><span className="grow" />{canWrite && <Btn kind="primary" onClick={() => setForm({})}>＋ {tr('قيد جديد', 'New entry')}</Btn>}</div>
    <div className="filters">
      <SelectInput label={tr('الحالة', 'Status')} value={f.status} onChange={(v) => setF({ ...f, status: v })} empty={tr('الكل', 'All')} options={[{ value: 'draft', label: tr('مسودة', 'Draft') }, { value: 'posted', label: tr('مرحّل', 'Posted') }]} />
      <TextInput label={tr('من', 'From')} type="date" value={f.from} onChange={(v) => setF({ ...f, from: v })} />
      <TextInput label={tr('إلى', 'To')} type="date" value={f.to} onChange={(v) => setF({ ...f, to: v })} />
      <TextInput label={tr('بحث', 'Search')} value={f.search} onChange={(v) => setF({ ...f, search: v })} /></div>
    <Loading loading={loading} error={error}>
      <Table rows={data?.rows ?? []} onRow={(r) => void open(r.id)} cols={[
        { key: 'entryNo', label: tr('الرقم', 'No.') }, { key: 'date', label: tr('التاريخ', 'Date') }, { key: 'description', label: tr('البيان', 'Description') },
        { key: 'sourceType', label: tr('المصدر', 'Source') }, { key: 'totalMinor', label: tr('المبلغ', 'Amount'), num: true, render: (r) => money(r.totalMinor) },
        { key: 'status', label: tr('الحالة', 'Status'), render: (r) => <Status v={r.status} /> }]} />
      {data && data.total > data.rows.length && <p className="muted small">{tr(`يعرض ${data.rows.length} من ${data.total}. ضيّق البحث.`, `Showing ${data.rows.length} of ${data.total}. Narrow the filters.`)}</p>}
    </Loading>
    {view && <Modal wide title={`${view.entryNo} — ${view.date}`} onClose={() => setView(null)}>
      <p>{view.description} <Status v={view.status} /> {view.reversalOfId && <span className="muted small">({tr('عكس قيد', 'reversal')})</span>}</p>
      <Table rows={view.lines} cols={[
        { key: 'account', label: tr('الحساب', 'Account'), render: (l) => { const a = accById.get(l.accountId); return a ? `${a.code} ${a.nameAr}` : l.accountId; } },
        { key: 'memo', label: tr('ملاحظة', 'Memo'), render: (l) => <>{l.memo}{l.origCurrency && <span className="muted small"> {l.origAmountMinor ? `(${l.origCurrency} ${money(l.origAmountMinor)})` : `(${l.origCurrency})`}</span>}</> },
        { key: 'debitMinor', label: tr('مدين', 'Debit'), num: true, render: (l) => (l.debitMinor ? money(l.debitMinor) : '') },
        { key: 'creditMinor', label: tr('دائن', 'Credit'), num: true, render: (l) => (l.creditMinor ? money(l.creditMinor) : '') }]} />
      {canWrite && <footer>
        {view.status === 'draft' && <><Btn kind="danger" onClick={async () => { if (confirm(tr('حذف المسودة؟', 'Delete this draft?'))) { await act(() => call('journal:deleteDraft', { id: view.id }), tr('تم الحذف', 'Deleted')); setView(null); reload(); } }}>{tr('حذف', 'Delete')}</Btn>
          <Btn onClick={() => { setForm({ id: view.id }); }}>{tr('تعديل', 'Edit')}</Btn>
          <Btn kind="primary" onClick={async () => { const r = await act(() => call('journal:post', { id: view.id }), tr('تم الترحيل', 'Posted')); if (r) { setView(r); reload(); } }}>{tr('ترحيل', 'Post')}</Btn></>}
        {view.status === 'posted' && <Btn onClick={async () => { const date = prompt(tr('تاريخ القيد العكسي', 'Reversal date'), today()); if (date) { const r = await act(() => call('journal:reverse', { id: view.id, date }), tr('تم إنشاء القيد العكسي', 'Reversal posted')); if (r) { setView(null); reload(); } } }}>{tr('عكس القيد', 'Reverse')}</Btn>}
      </footer>}</Modal>}
    {form && accounts.data && <EntryForm id={form.id} accounts={accounts.data.filter((a) => a.isPostable && a.isActive)} onClose={() => setForm(null)} onSaved={() => { setForm(null); setView(null); reload(); }} />}
  </section>;
}

function EntryForm({ id, accounts, onClose, onSaved }: { id?: string; accounts: Row[]; onClose: () => void; onSaved: () => void }) {
  const { tr, base, money } = useApp(); const act = useAct();
  const [date, setDate] = useState(today()); const [description, setDescription] = useState('');
  const [lines, setLines] = useState<Line[]>(() => ensureTrailingBlank([]));
  const accs = useMemo(() => accounts.map((a) => ({ id: a.id as number, code: a.code as string, nameAr: a.nameAr as string, nameEn: a.nameEn as string | null })), [accounts]);
  const loaded = useLoad<Row | null>(async () => {
    if (!id) return null;
    const e = await call('journal:get', { id });
    setDate(e.date); setDescription(e.description);
    setLines(ensureTrailingBlank(e.lines.map((l: Row) => { const a = accs.find((x) => x.id === l.accountId); return {
      account: a ? accLabel(a) : '', debit: l.debitMinor ? toDecimalString(l.debitMinor, base.minorUnits) : '', credit: l.creditMinor ? toDecimalString(l.creditMinor, base.minorUnits) : '',
      currency: l.origCurrency ?? '', memo: l.memo ?? '' }; })));
    return e;
  }, [id]);
  const t = totals(lines, base.minorUnits), errs = lineErrors(lines, accs, base.minorUnits);
  const hasErr = errs.some(Boolean), hasLines = lines.some((l) => l.account || l.debit || l.credit);
  const save = async (post: boolean) => {
    const saved = await act(async () => {
      if (hasErr) throw new Error(tr('صحّح الأسطر المظللة أولاً', 'Fix the highlighted lines first'));
      const payload = { date, description, lines: toPayload(lines, accs) };
      const e = id ? await call('journal:updateDraft', { id, entry: payload }) : await call('journal:createDraft', payload);
      return post ? call('journal:post', { id: e.id }) : e;
    }, post ? tr('تم الترحيل', 'Posted') : tr('تم حفظ المسودة', 'Draft saved'));
    if (saved) onSaved();
  };
  return <Modal wide title={id ? tr('تعديل مسودة', 'Edit draft') : tr('قيد جديد', 'New entry')} onClose={onClose}>
    <Loading loading={loaded.loading} error={loaded.error}>
      <div className="grid"><TextInput label={tr('التاريخ', 'Date')} type="date" value={date} onChange={setDate} /><TextInput label={tr('البيان', 'Description')} value={description} onChange={setDescription} wide /></div>
      <JournalGrid accounts={accs} lines={lines} onChange={setLines} minorUnits={base.minorUnits} baseCode={base.code} />
      <div className="bar"><span className="grow" />
        {t.foreign ? <span className="muted small">{tr('يُحسب التوازن بعد التحويل عند الحفظ', 'Balance is checked after conversion on save')}</span>
          : <span className={t.balanced ? 'ok' : 'error'}>{tr('مدين', 'Dr')} {t.valid ? money(t.dr) : '—'} · {tr('دائن', 'Cr')} {t.valid ? money(t.cr) : '—'} · {tr('الفرق', 'Diff')} {t.valid ? money(t.diff) : '—'}</span>}</div>
      <footer><Btn onClick={onClose}>{tr('إلغاء', 'Cancel')}</Btn><Btn onClick={() => void save(false)} disabled={!hasLines || hasErr}>{tr('حفظ كمسودة', 'Save draft')}</Btn>
        <Btn kind="primary" onClick={() => void save(true)} disabled={hasErr || !(t.foreign || t.balanced)}>{tr('ترحيل', 'Post')}</Btn></footer>
    </Loading></Modal>;
}
