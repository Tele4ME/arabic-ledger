import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { call } from './api';
import { queryClient, useLoadQ } from './query';
import { formatMoney } from '../shared/money';
import type { SessionUser } from '../shared/types';

export type Lang = 'ar' | 'en';
export type Row = Record<string, any>;

export interface AppState {
  lang: Lang; tr: (ar: string, en: string) => string; user: SessionUser;
  base: { code: string; minorUnits: number };
  notify: (msg: string, kind?: 'ok' | 'error') => void;
  money: (minor: number, minorUnits?: number) => string;
}
export const AppCtx = createContext<AppState>(null as unknown as AppState);
export const useApp = () => useContext(AppCtx);

export const today = () => new Date().toISOString().slice(0, 10);
export const monthStart = () => today().slice(0, 8) + '01';
export function downloadText(name: string, text: string, mime = 'text/csv;charset=utf-8') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: mime })); a.download = name; a.click(); URL.revokeObjectURL(a.href);
}
export const moneyLocale = (lang: Lang) => (lang === 'ar' ? 'ar-SA-u-nu-latn' : 'en-US'); // Latin digits by default in both languages
export const fmt = (lang: Lang) => (minor: number, mu = 2) => formatMoney(minor, mu, moneyLocale(lang));

/** Loads data and re-loads when deps change or reload() is called (backed by TanStack Query: see query.tsx). */
export const useLoad = useLoadQ;
export { useCall } from './query';

/** Runs an async action, surfaces failures as a notice, returns the result (or undefined on failure). */
export function useAct() {
  const { notify } = useApp();
  return useCallback(async <T,>(fn: () => Promise<T>, okMsg?: string): Promise<T | undefined> => {
    try { const r = await fn(); void queryClient.invalidateQueries(); if (okMsg) notify(okMsg, 'ok'); return r; }
    catch (e) { notify((e as Error).message, 'error'); return undefined; }
  }, [notify]);
}

export function Btn(p: { children: ReactNode; onClick?: () => void; kind?: 'primary' | 'danger' | 'ghost'; disabled?: boolean; title?: string; type?: 'button' | 'submit' }) {
  return <button type={p.type ?? 'button'} className={`btn ${p.kind ?? ''}`} onClick={p.onClick} disabled={p.disabled} title={p.title}>{p.children}</button>;
}
export function Field(p: { label: string; children: ReactNode; wide?: boolean }) {
  return <label className={`field ${p.wide ? 'wide' : ''}`}><span>{p.label}</span>{p.children}</label>;
}
export function TextInput(p: { label: string; value: string; onChange: (v: string) => void; type?: string; placeholder?: string; wide?: boolean; list?: string; ltr?: boolean; autoFocus?: boolean }) {
  return <Field label={p.label} wide={p.wide}><input value={p.value} type={p.type ?? 'text'} placeholder={p.placeholder} list={p.list} autoFocus={p.autoFocus}
    dir={p.ltr || p.type === 'number' || p.type === 'date' ? 'ltr' : undefined} onChange={(e) => p.onChange(e.target.value)} /></Field>;
}
export function SelectInput(p: { label: string; value: string; onChange: (v: string) => void; options: { value: string; label: string }[]; empty?: string; wide?: boolean }) {
  return <Field label={p.label} wide={p.wide}><select value={p.value} onChange={(e) => p.onChange(e.target.value)}>
    {p.empty !== undefined && <option value="">{p.empty}</option>}
    {p.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></Field>;
}
export function Modal(p: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => { const k = (e: KeyboardEvent) => e.key === 'Escape' && p.onClose(); window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [p]);
  return <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && p.onClose()}>
    <div className={`modal ${p.wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={p.title}>
      <header><h3>{p.title}</h3><button className="btn ghost" onClick={p.onClose} aria-label="close">✕</button></header>
      <div className="body">{p.children}</div></div></div>;
}
export interface Col { key: string; label: string; num?: boolean; render?: (r: Row) => ReactNode }
export function Table(p: { cols: Col[]; rows: Row[]; onRow?: (r: Row) => void; empty?: string; foot?: ReactNode; rowClass?: (r: Row) => string }) {
  const { tr } = useApp();
  return <div className="tablewrap"><table>
    <thead><tr>{p.cols.map((c) => <th key={c.key} className={c.num ? 'num' : ''}>{c.label}</th>)}</tr></thead>
    <tbody>
      {p.rows.map((r, i) => <tr key={r.id ?? r.accountId ?? i} className={`${p.onRow ? 'click' : ''} ${p.rowClass?.(r) ?? ''}`} onClick={() => p.onRow?.(r)}>
        {p.cols.map((c) => <td key={c.key} className={c.num ? 'num' : ''}>{c.render ? c.render(r) : String(r[c.key] ?? '')}</td>)}</tr>)}
      {!p.rows.length && <tr><td colSpan={p.cols.length} className="muted center">{p.empty ?? tr('لا توجد بيانات', 'Nothing to show')}</td></tr>}
    </tbody>{p.foot && <tfoot>{p.foot}</tfoot>}</table></div>;
}
export function Tabs(p: { tabs: { key: string; label: string }[]; active: string; onChange: (k: string) => void }) {
  return <div className="tabs" role="tablist">{p.tabs.map((t) => <button key={t.key} role="tab" aria-selected={t.key === p.active} className={t.key === p.active ? 'active' : ''} onClick={() => p.onChange(t.key)}>{t.label}</button>)}</div>;
}
export function Status({ v }: { v: string }) {
  const { tr } = useApp();
  const map: Record<string, [string, string]> = { draft: ['مسودة', 'Draft'], issued: ['صادرة', 'Issued'], void: ['ملغاة', 'Void'], posted: ['مرحّل', 'Posted'], confirmed: ['مؤكد', 'Confirmed'], converted: ['محوّل', 'Converted'], cancelled: ['ملغى', 'Cancelled'], paid: ['مدفوع', 'Paid'], open: ['مفتوحة', 'Open'], closed: ['مغلقة', 'Closed'] };
  const t = map[v]; return <span className={`pill ${v}`}>{t ? tr(t[0], t[1]) : v}</span>;
}
export function Loading({ loading, error, children }: { loading: boolean; error: string | null; children: ReactNode }) {
  const { tr } = useApp();
  if (error) return <p role="alert" className="error">{error}</p>;
  if (loading) return <p className="muted">{tr('جارٍ التحميل…', 'Loading…')}</p>;
  return <>{children}</>;
}

// ───────────── generic create/edit page for simple master data ─────────────
export interface FieldDef { name: string; label: string; type?: 'text' | 'date' | 'select' | 'checkbox' | 'ltr'; options?: { value: string; label: string }[]; from?: (r: Row) => string; wide?: boolean; createOnly?: boolean; required?: boolean }
export function CrudPage(p: { title: string; base: string; listArgs?: Row; cols: Col[]; fields: FieldDef[]; rowActions?: (r: Row, reload: () => void) => ReactNode; readOnly?: boolean; noEdit?: boolean; createChannel?: string; toolbar?: ReactNode }) {
  const { tr } = useApp(); const act = useAct();
  const { data, error, loading, reload } = useLoad<Row[]>(() => call(`${p.base}:list`, p.listArgs), [p.base, JSON.stringify(p.listArgs)]);
  const [edit, setEdit] = useState<{ id?: number; values: Record<string, string> } | null>(null);
  const open = (r?: Row) => setEdit({ id: r?.id, values: Object.fromEntries(p.fields.map((f) => [f.name, r ? (f.from ? f.from(r) : String(r[f.name] ?? '')) : f.type === 'checkbox' ? '1' : ''])) });
  const save = async () => {
    if (!edit) return;
    const values: Row = { ...edit.values };
    for (const f of p.fields) { if (f.type === 'checkbox') values[f.name] = edit.values[f.name] === '1'; else if (values[f.name] === '') delete values[f.name]; }
    const ok = await act(() => call(edit.id ? `${p.base}:update` : p.createChannel ?? `${p.base}:create`, edit.id ? { id: edit.id, patch: values } : values), tr('تم الحفظ', 'Saved'));
    if (ok !== undefined) { setEdit(null); reload(); }
  };
  return <section>
    <div className="bar"><h2>{p.title}</h2><span className="grow" />{p.toolbar}{!p.readOnly && <Btn kind="primary" onClick={() => open()}>＋ {tr('جديد', 'New')}</Btn>}</div>
    <Loading loading={loading} error={error}>
      <Table cols={[...p.cols, ...(p.rowActions || !p.readOnly ? [{ key: '_a', label: '', render: (r: Row) => <span className="actions" onClick={(e) => e.stopPropagation()}>
        {!p.readOnly && !p.noEdit && <Btn kind="ghost" onClick={() => open(r)}>{tr('تعديل', 'Edit')}</Btn>}{p.rowActions?.(r, reload)}</span> }] : [])]} rows={data ?? []} />
    </Loading>
    {edit && <Modal title={edit.id ? tr('تعديل', 'Edit') : tr('جديد', 'New')} onClose={() => setEdit(null)}>
      <div className="grid">{p.fields.filter((f) => !(edit.id && f.createOnly)).map((f) => {
        const v = edit.values[f.name] ?? ''; const set = (x: string) => setEdit({ ...edit, values: { ...edit.values, [f.name]: x } });
        if (f.type === 'select') return <SelectInput key={f.name} label={f.label} value={v} onChange={set} options={f.options ?? []} wide={f.wide} />;
        if (f.type === 'checkbox') return <Field key={f.name} label={f.label}><input type="checkbox" checked={v === '1'} onChange={(e) => set(e.target.checked ? '1' : '0')} /></Field>;
        return <TextInput key={f.name} label={f.label} value={v} onChange={set} type={f.type === 'date' ? 'date' : 'text'} ltr={f.type === 'ltr'} wide={f.wide} />;
      })}</div>
      <footer><Btn onClick={() => setEdit(null)}>{tr('إلغاء', 'Cancel')}</Btn><Btn kind="primary" onClick={save}>{tr('حفظ', 'Save')}</Btn></footer>
    </Modal>}
  </section>;
}
