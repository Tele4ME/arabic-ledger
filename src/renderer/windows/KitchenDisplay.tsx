import { useCallback, useEffect, useState } from 'react';
import { call } from '../api';

interface KLine { id: number; name: string; qty: number; note: string; status: 'sent' | 'ready' }
interface Ticket { key: string; checkId: string; checkNo: number; table: string | null; channel: string; station: string; sentAt: string; lines: KLine[] }

/** Kitchen / bar display: one card per (check, station, send). Reads the check lines, so what the waiter sends is exactly what is cooked. */
export function KitchenDisplay() {
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [station, setStation] = useState('');
  const load = useCallback(() => { void call<Ticket[]>('kds:list', station ? { station } : {}).then(setTickets).catch(() => undefined); }, [station]);
  useEffect(() => { load(); const off = window.ledger.on('ledger:event:kds', load); const t = setInterval(load, window.ledger.windowKind === 'kitchen' ? 20_000 : 4_000); return () => { off(); clearInterval(t); }; }, [load]);
  const mins = (iso: string) => Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return (
    <div dir="rtl">
      <div className="filters"><select value={station} onChange={(e) => setStation(e.target.value)} aria-label="station">
        <option value="">كل المحطات · All</option><option value="kitchen">المطبخ · Kitchen</option><option value="bar">البار · Bar</option><option value="cold">البارد · Cold</option><option value="dessert">الحلويات · Dessert</option></select></div>
      <div className="kds">
        {tickets.map((t) => {
          const ready = t.lines.every((l) => l.status === 'ready');
          return (
            <section key={t.key} className={`ticket ${ready ? 'ready' : 'preparing'}`}>
              <header><b>{t.table ? `طاولة ${t.table}` : `#${t.checkNo}`}</b><span className="muted small">{t.station} · {mins(t.sentAt)} د</span></header>
              <ul>{t.lines.map((l) => <li key={l.id}>{l.qty} × {l.name}{l.note ? <em> — {l.note}</em> : null}{l.status === 'ready' ? ' ✓' : ''}</li>)}</ul>
              <button className="btn primary" onClick={() => void call('kds:bump', { checkId: t.checkId, station: t.station, status: ready ? 'served' : 'ready' }).then(load)}>{ready ? 'تم التسليم · Served' : 'جاهز · Ready'}</button>
            </section>
          );
        })}
        {!tickets.length && <p className="muted center">لا توجد طلبات · No open tickets</p>}
      </div>
    </div>
  );
}
