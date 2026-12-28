import { BrowserWindow } from 'electron';
import { mmToMicrons, printableMm } from './receipt';
import { sendRaw, type RawTarget } from './rawprinter';

export interface PrinterInfo { name: string; displayName: string; isDefault: boolean }
export interface PrintOpts { deviceName: string; paperMm: 58 | 80; copies: number; silent: boolean }

const hidden = () => new BrowserWindow({ show: false, width: 420, webPreferences: { sandbox: true, javascript: true, contextIsolation: true, nodeIntegration: false, webSecurity: true } });
const PX_TO_MICRON = 264.583;     // 1 CSS px at 96 dpi

async function load(html: string): Promise<{ win: BrowserWindow; heightMicrons: number }> {
  const win = hidden();
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  await win.loadURL(`data:text/html;charset=utf-8;base64,${Buffer.from(html, 'utf8').toString('base64')}`);
  await new Promise((r) => setTimeout(r, 200));                            // embedded data: fonts must be decoded before measuring
  const px = Number(await win.webContents.executeJavaScript('document.documentElement.scrollHeight')) || 800;
  return { win, heightMicrons: Math.ceil(px * PX_TO_MICRON) + 4000 };
}

/** Real devices. Not unit-tested (needs Electron + hardware): the pure parts (HTML, bytes, commands) are in receipt.ts / escpos.ts / rawprinter.ts. */
export const devices = {
  async listPrinters(): Promise<PrinterInfo[]> {
    const w = hidden();
    try { return (await w.webContents.getPrintersAsync()).map((p) => ({ name: p.name, displayName: p.displayName || p.name, isDefault: !!(p as { isDefault?: boolean }).isDefault })); }
    finally { w.destroy(); }
  },
  /** Prints the receipt page on a roll: the page is exactly as tall as the content, so no blank metres of paper. */
  async printHtml(html: string, o: PrintOpts): Promise<void> {
    const { win, heightMicrons } = await load(html);
    try {
      await new Promise<void>((res, rej) => win.webContents.print({
        silent: o.silent, deviceName: o.deviceName || undefined, printBackground: true, copies: o.copies, margins: { marginType: 'none' },
        pageSize: { width: mmToMicrons(o.paperMm), height: heightMicrons }
      }, (ok, why) => (ok ? res() : rej(new Error(why || 'print failed')))));
    } finally { win.destroy(); }
  },
  async receiptPdf(html: string, paperMm: 58 | 80): Promise<Buffer> {
    const { win, heightMicrons } = await load(html);
    try { return await win.webContents.printToPDF({ printBackground: true, preferCSSPageSize: false, pageSize: { width: mmToMicrons(paperMm) / 25400, height: heightMicrons / 25400 }, margins: { top: 0, bottom: 0, left: 0, right: 0 } }); }
    finally { win.destroy(); }
  },
  sendRaw: (bytes: Uint8Array, target: RawTarget) => sendRaw(bytes, target),
  printableMm
};
export type Devices = typeof devices;
