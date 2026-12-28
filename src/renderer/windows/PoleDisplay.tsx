import { useEffect, useState } from 'react';
import { call } from '../api';

interface Frame { lines: { name: string; qty: number; total: string }[]; total: string; message: string }

/** Customer pole / second-screen display. Read-only: it can only receive frames pushed by the cashier window of the same branch. */
export function PoleDisplay() {
  const [f, setF] = useState<Frame | null>(null);
  useEffect(() => {
    void call<Frame | null>('pole:state').then(setF).catch(() => undefined);
    return window.ledger.on('ledger:event:pole', (p) => setF(p as Frame));
  }, []);
  return (
    <div className="pole" dir="rtl">
      <h1>{f?.message || 'أهلاً وسهلاً · Welcome'}</h1>
      <table><tbody>{(f?.lines ?? []).map((l, i) => <tr key={i}><td>{l.name}</td><td className="num">{l.qty}</td><td className="num">{l.total}</td></tr>)}</tbody></table>
      <div className="pole-total"><span>الإجمالي · Total</span><b className="num">{f?.total ?? ''}</b></div>
    </div>
  );
}
