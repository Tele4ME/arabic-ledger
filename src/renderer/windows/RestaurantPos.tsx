import { useCallback, useEffect, useState } from 'react';
import { call } from '../api';
import { toDecimalString } from '../../shared/money';

type Row = Record<string, any>;
const m = (v: number) => toDecimalString(v, 2);

/** Waiter / cashier screen: floor → check → add dishes (with options) → send to the kitchen → discount (manager approves) → pay. */
export function RestaurantPos() {
  const [floor, setFloor] = useState<Row[]>([]); const [menu, setMenu] = useState<Row>({ items: [], categories: [] });
  const [check, setCheck] = useState<Row | null>(null); const [shift, setShift] = useState<Row | null>(null);
  const [cat, setCat] = useState<number | null>(null); const [msg, setMsg] = useState(''); const [tip, setTip] = useState(''); const [tendered, setTendered] = useState('');
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => { try { setMsg(''); return await fn(); } catch (e) { setMsg((e as Error).message); return undefined; } }, []);
  const loadFloor = useCallback(() => { void call<Row[]>('restaurant:floor').then(setFloor).catch(() => undefined); void call<Row | null>('restaurant:currentShift').then(setShift).catch(() => undefined); }, []);
  useEffect(() => { loadFloor(); void call<Row>('restaurant:menu').then(setMenu).catch(() => undefined); }, [loadFloor]);
  const open = async (id: string) => setCheck(await call<Row>('restaurant:check', { checkId: id }));
  const tap = async (t: Row) => { const c = t.check_id ? await run(() => call<Row>('restaurant:check', { checkId: t.check_id })) : await run(() => call<Row>('restaurant:openCheck', { tableId: t.id })); if (c) { setCheck(c); loadFloor(); } };
  const takeaway = async () => { const c = await run(() => call<Row>('restaurant:openCheck', { channel: 'takeaway' })); if (c) setCheck(c); };
  const add = async (itemId: number, modifierIds: number[] = []) => { if (!check) return; const c = await run(() => call<Row>('restaurant:addLine', { checkId: check.id, itemId, modifierIds })); if (c) setCheck(c); };
  const act = async (ch: string, p: Row) => { const c = await run(() => call<Row>(ch, p)); if (c) { if (c.check) setCheck(c.check); else if (c.id) setCheck(c); loadFloor(); } return c; };
  const pay = async (method: string) => { const r = await act('restaurant:pay', { checkId: check!.id, method, tip: tip || undefined, tendered: method === 'cash' && tendered ? tendered : undefined, prepaidCode: method === 'prepaid' ? prompt('Code') ?? '' : undefined }); if (r?.closed) { setMsg(r.changeMinor ? `الباقي ${m(r.changeMinor)}` : 'تم الدفع ✓'); setCheck(null); setTip(''); setTendered(''); } };
  const items: Row[] = (menu.items as Row[]).filter((i) => cat == null || i.menu_category_id === cat);
  if (!shift) return <div className="rest" dir="rtl"><p>افتح الوردية أولاً · Open your shift first</p><button className="btn primary" onClick={() => void run(() => call('restaurant:openShift', { float: prompt('عهدة الصندوق · Opening float', '0') ?? '0' })).then(loadFloor)}>فتح وردية · Open shift</button><p className="muted">{msg}</p></div>;
  if (!check) return (
    <div className="rest" dir="rtl">
      <div className="filters"><button className="btn" onClick={() => void takeaway()}>سفري · Takeaway</button>
        <button className="btn" onClick={() => { const v = prompt('العدّ الفعلي للنقد · Counted cash'); if (v != null) void run(() => call<Row>('restaurant:closeShift', { countedCash: v })).then((r) => { if (r) { setMsg(`${r.zNo} ✓`); loadFloor(); } }); }}>إغلاق الوردية · Z-report</button></div>
      {floor.map((s) => <section key={s.id}><h3>{s.name_ar}</h3><div className="grid">{(s.tables as Row[]).map((t) => <button key={t.id} className={`btn ${t.check_id ? 'primary' : ''}`} onClick={() => void tap(t)}>{t.number}{t.check_id ? ` · ${m(t.total_minor)}` : ''}</button>)}</div></section>)}
      <p className="muted">{msg}</p>
    </div>
  );
  return (
    <div className="rest" dir="rtl">
      <aside>
        <h3>{check.tableNumber ? `طاولة ${check.tableNumber}` : `#${check.check_no}`} <button className="btn" onClick={() => { setCheck(null); loadFloor(); }}>↩</button></h3>
        <ul>{(check.lines as Row[]).filter((l) => l.status !== 'void').map((l) => <li key={l.id}>{l.qty_milli / 1000} × {l.description} — {m(Math.round(l.qty_milli * l.unit_price_minor / 1000))} <em className="muted small">{l.status}</em>
          <button className="btn" onClick={() => { const reason = l.status === 'ordered' ? '' : prompt('السبب · Reason') ?? ''; void act('restaurant:voidLine', { lineId: l.id, reason, waste: l.status !== 'ordered' && confirm('هل حُضّر الطعام؟ · Was it already made?') }).then(() => open(check.id)); }}>✕</button></li>)}</ul>
        <p>الإجمالي · Total: <b>{m(check.total_minor)}</b> {check.discount_minor + check.comp_minor + check.staff_minor > 0 && <span className="muted">(خصم {m(check.discount_minor + check.comp_minor + check.staff_minor)})</span>} · المتبقي {m(check.dueMinor)}</p>
        <div className="filters">
          <button className="btn" disabled={!(check.lines as Row[]).some((l) => l.status === 'ordered')} onClick={() => void act('restaurant:send', { checkId: check.id }).then(() => open(check.id))}>أرسل للمطبخ · Send</button>
          <button className="btn" onClick={() => { const pct = Number(prompt('نسبة الخصم % · Discount %', '10')); const kind = pct ? (prompt('discount / comp / staff', 'discount') ?? 'discount') : 'discount'; if (pct >= 0) void act('restaurant:discount', { checkId: check.id, pct, kind, reason: prompt('السبب · Reason') ?? '' }); }}>خصم · Discount</button></div>
        <div className="filters"><input placeholder="إكرامية · Tip" value={tip} onChange={(e) => setTip(e.target.value)} /><input placeholder="المدفوع نقداً · Tendered" value={tendered} onChange={(e) => setTendered(e.target.value)} /></div>
        <div className="filters">{['cash', 'card', 'delivery', 'prepaid'].map((k) => <button key={k} className="btn primary" disabled={check.dueMinor <= 0} onClick={() => void pay(k)}>{k}</button>)}
          {check.dueMinor <= 0 && (check.lines as Row[]).some((l) => l.status !== 'void') && <button className="btn primary" onClick={() => void act('restaurant:closeCheck', { checkId: check.id }).then(() => setCheck(null))}>إغلاق · Close</button>}</div>
        <p className="muted">{msg}</p>
      </aside>
      <div>
        <div className="filters"><button className="btn" onClick={() => setCat(null)}>الكل</button>{(menu.categories as Row[]).map((c) => <button key={c.id} className="btn" onClick={() => setCat(c.id)}>{c.name_ar}</button>)}</div>
        <div className="grid">{items.map((it) => <div key={it.id}><button className="btn" onClick={() => void add(it.id)}>{it.name_ar}<br /><small>{m(it.sale_price_minor)}</small></button>
          {(it.modifiers as Row[]).map((mo) => <button key={mo.id} className="btn small" onClick={() => void add(it.id, [mo.id])}>+ {mo.name_ar}</button>)}</div>)}</div>
      </div>
    </div>
  );
}
