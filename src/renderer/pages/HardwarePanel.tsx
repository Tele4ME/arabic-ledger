import { useState } from 'react';
import { call } from '../api';
import { Btn, Loading, SelectInput, TextInput, useAct, useApp, useLoad } from '../ui';
import type { HardwareConfig } from '../../shared/hardware';

interface Printer { name: string; displayName: string; isDefault: boolean }

/** Settings → Hardware (administrator): receipt printer and paper, cash drawer, barcode scanner timing, customer display. Stored for THIS computer only. */
export function HardwarePanel() {
  const { tr } = useApp(); const act = useAct();
  const cfg = useLoad<HardwareConfig>(() => call('hardware:get'), []);
  const printers = useLoad<Printer[]>(() => call('hardware:printers'), []);
  const [d, setD] = useState<HardwareConfig | null>(null);
  const c = d ?? cfg.data;
  const upd = <K extends keyof HardwareConfig>(k: K, patch: Partial<HardwareConfig[K]>) => c && setD({ ...c, [k]: { ...c[k], ...patch } });
  const save = async () => { if (c) { const r = await act(() => call<HardwareConfig>('hardware:set', { config: c }), tr('تم الحفظ', 'Saved')); if (r) { setD(null); cfg.reload(); } } };
  return <section><h2>{tr('الأجهزة', 'Hardware')}</h2>
    <p className="muted small">{tr('هذه الإعدادات خاصة بهذا الجهاز فقط (كل نقطة بيع لها إعداداتها).', 'These settings belong to THIS computer only (every till has its own).')}</p>
    <Loading loading={cfg.loading} error={cfg.error}>{c && <>
      <h3>{tr('طابعة الإيصالات', 'Receipt printer')}</h3>
      <div className="grid">
        <SelectInput label={tr('الطابعة', 'Printer')} value={c.printer.name} onChange={(v) => upd('printer', { name: v })} empty={tr('— بدون طابعة —', '— none —')}
          options={(printers.data ?? []).map((p) => ({ value: p.name, label: p.displayName + (p.isDefault ? ' ★' : '') }))} />
        <SelectInput label={tr('عرض الورق', 'Paper width')} value={String(c.printer.paperMm)} onChange={(v) => upd('printer', { paperMm: v === '58' ? 58 : 80 })} options={[{ value: '80', label: '80 mm' }, { value: '58', label: '58 mm' }]} />
        <SelectInput label={tr('لغة الإيصال', 'Receipt language')} value={c.printer.lang} onChange={(v) => upd('printer', { lang: v === 'en' ? 'en' : 'ar' })} options={[{ value: 'ar', label: 'العربية' }, { value: 'en', label: 'English' }]} />
        <SelectInput label={tr('الأرقام', 'Digits')} value={c.printer.digits} onChange={(v) => upd('printer', { digits: v === 'arab' ? 'arab' : 'latn' })} options={[{ value: 'latn', label: '0123456789' }, { value: 'arab', label: '٠١٢٣٤٥٦٧٨٩' }]} />
        <TextInput label={tr('عدد النسخ', 'Copies')} value={String(c.printer.copies)} onChange={(v) => upd('printer', { copies: Math.min(3, Math.max(1, Number(v) || 1)) })} ltr />
        <TextInput label={tr('سطر أسفل الإيصال', 'Footer line')} value={c.printer.footer} onChange={(v) => upd('printer', { footer: v })} wide />
      </div>
      <label className="row"><input type="checkbox" checked={c.printer.autoPrint} onChange={(e) => upd('printer', { autoPrint: e.target.checked })} /> {tr('طباعة الإيصال تلقائياً بعد البيع', 'Print the receipt automatically after a sale')}</label>
      <label className="row"><input type="checkbox" checked={c.printer.silent} onChange={(e) => upd('printer', { silent: e.target.checked })} /> {tr('طباعة صامتة (بدون نافذة)', 'Silent printing (no dialog)')}</label>
      <label className="row"><input type="checkbox" checked={c.printer.showQr} onChange={(e) => upd('printer', { showQr: e.target.checked })} /> {tr('رمز QR الضريبي', 'Tax QR code')}</label>
      <h3>{tr('درج النقود', 'Cash drawer')}</h3>
      <div className="grid">
        <SelectInput label={tr('طريقة الفتح', 'How it opens')} value={c.drawer.mode} onChange={(v) => upd('drawer', { mode: v === 'printer' || v === 'serial' ? v : 'none' })}
          options={[{ value: 'none', label: tr('لا يوجد', 'No drawer') }, { value: 'printer', label: tr('عبر الطابعة (RJ11)', 'Through the receipt printer (RJ11)') }, { value: 'serial', label: tr('منفذ تسلسلي', 'Serial port') }]} />
        {c.drawer.mode === 'serial' && <TextInput label={tr('المنفذ (COM3 أو /dev/ttyUSB0)', 'Port (COM3 or /dev/ttyUSB0)')} value={c.drawer.serialPort} onChange={(v) => upd('drawer', { serialPort: v })} ltr />}
        {c.drawer.mode !== 'none' && <SelectInput label={tr('السن', 'Pin')} value={String(c.drawer.pin)} onChange={(v) => upd('drawer', { pin: v === '1' ? 1 : 0 })} options={[{ value: '0', label: 'Pin 2 (default)' }, { value: '1', label: 'Pin 5' }]} />}
      </div>
      {c.drawer.mode !== 'none' && <label className="row"><input type="checkbox" checked={c.drawer.openOnCash} onChange={(e) => upd('drawer', { openOnCash: e.target.checked })} /> {tr('افتح الدرج عند الدفع نقداً', 'Open the drawer on cash payments')}</label>}
      <h3>{tr('قارئ الباركود', 'Barcode scanner')}</h3>
      <label className="row"><input type="checkbox" checked={c.scanner.enabled} onChange={(e) => upd('scanner', { enabled: e.target.checked })} /> {tr('مفعّل (قارئ بوضع لوحة المفاتيح)', 'Enabled (keyboard-wedge scanner)')}</label>
      <div className="grid"><TextInput label={tr('أقل طول للرمز', 'Minimum code length')} value={String(c.scanner.minLength)} onChange={(v) => upd('scanner', { minLength: Math.min(20, Math.max(2, Number(v) || 4)) })} ltr />
        <TextInput label={tr('أقصى فاصل بين الأحرف (مللي ثانية)', 'Max gap between characters (ms)')} value={String(c.scanner.maxGapMs)} onChange={(v) => upd('scanner', { maxGapMs: Math.min(200, Math.max(10, Number(v) || 50)) })} ltr /></div>
      <label className="row"><input type="checkbox" checked={c.display.autoOpen} onChange={(e) => upd('display', { autoOpen: e.target.checked })} /> {tr('فتح شاشة العميل مع الكاشير', 'Open the customer display with the cashier')}</label>
      <div className="filters">
        <Btn kind="primary" onClick={() => void save()}>{tr('حفظ', 'Save')}</Btn>
        <Btn onClick={() => void act(() => call('hardware:testPrint'), tr('أُرسلت صفحة الاختبار', 'Test page sent'))}>{tr('طباعة صفحة اختبار', 'Print test page')}</Btn>
        {c.drawer.mode !== 'none' && <Btn onClick={() => void act(() => call('hardware:testDrawer'), tr('أُرسلت إشارة الفتح', 'Open signal sent'))}>{tr('اختبار الدرج', 'Test drawer')}</Btn>}
        <Btn onClick={printers.reload}>{tr('تحديث قائمة الطابعات', 'Refresh printers')}</Btn>
      </div>
      <p className="muted small">{tr('احفظ الإعدادات قبل الاختبار. مسح الباركود: ركّز أي شاشة وامسح — يعمل القارئ كلوحة مفاتيح سريعة تنتهي بـ Enter.', 'Save before testing. To check the scanner, scan any code anywhere in the POS: it works as a very fast keyboard ending with Enter.')}</p>
    </>}</Loading></section>;
}
