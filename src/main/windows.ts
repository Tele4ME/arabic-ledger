import { BrowserWindow, screen, shell } from 'electron';
import path from 'node:path';
import type { WindowKind } from '../shared/types';

interface Spec { title: string; kiosk: boolean; width: number; height: number; display?: 'primary' | 'secondary' }
const SPECS: Record<WindowKind, Spec> = {
  main:       { title: 'Arabic Ledger',      kiosk: false, width: 1360, height: 860 },
  cashier:    { title: 'Retail Cashier',     kiosk: false, width: 1180, height: 780 },
  restaurant: { title: 'Restaurant POS',     kiosk: false, width: 1280, height: 800 },
  kitchen:    { title: 'Kitchen / Prep',     kiosk: false, width: 1280, height: 720 },
  pole:       { title: 'Customer Display',   kiosk: true,  width: 800,  height: 480, display: 'secondary' }
};
export const isWindowKind = (s: unknown): s is WindowKind => typeof s === 'string' && s in SPECS;

/**
 * The ONLY place windows are created. The kind of a window is decided here, in the main process, and remembered by
 * webContents.id — the renderer can say what it *thinks* it is (preload arg) but IPC authorisation uses `kindOf()`.
 */
export class WindowManager {
  private kinds = new Map<number, WindowKind>();
  private parents = new Map<number, number>();   // child webContents.id → opener webContents.id (session inheritance)
  constructor(private devUrl: string | undefined, private rendererDir: string, private preloadPath: string,
              private onClosed: (webContentsId: number) => void) {}

  kindOf(webContentsId: number): WindowKind | null { return this.kinds.get(webContentsId) ?? null; }
  openerOf(webContentsId: number): number | null { return this.parents.get(webContentsId) ?? null; }
  all(kind?: WindowKind): BrowserWindow[] { return BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && (!kind || this.kinds.get(w.webContents.id) === kind)); }

  /** Focus the existing single-instance window of that kind, or create one. Pole displays are one-per-opener. */
  open(kind: WindowKind, opener?: number): BrowserWindow {
    const existing = this.all(kind).find((w) => !opener || this.parents.get(w.webContents.id) === opener || kind === 'main');
    if (existing && kind !== 'cashier' && kind !== 'restaurant') { existing.show(); existing.focus(); return existing; }
    const spec = SPECS[kind];
    const displays = screen.getAllDisplays();
    const target = spec.display === 'secondary' && displays.length > 1 ? (displays.find((d) => d.id !== screen.getPrimaryDisplay().id) ?? displays[0]!) : screen.getPrimaryDisplay();
    const win = new BrowserWindow({
      title: spec.title, width: spec.width, height: spec.height, minWidth: 640, minHeight: 400, show: false,
      x: target.bounds.x + 40, y: target.bounds.y + 40, fullscreen: spec.kiosk && spec.display === 'secondary' && displays.length > 1, autoHideMenuBar: kind !== 'main',
      webPreferences: {
        preload: this.preloadPath, contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false,
        spellcheck: false, additionalArguments: [`--al-window=${kind}`]    // cosmetic only; main-side map is authoritative
      }
    });
    const id = win.webContents.id;
    this.kinds.set(id, kind); if (opener) this.parents.set(id, opener);
    win.once('ready-to-show', () => win.show());
    win.on('closed', () => { this.kinds.delete(id); this.parents.delete(id); this.onClosed(id); });
    win.webContents.setWindowOpenHandler(({ url }) => { if (url.startsWith('https://')) void shell.openExternal(url); return { action: 'deny' }; });
    win.webContents.on('will-navigate', (e, url) => { if (!this.devUrl || !url.startsWith(this.devUrl)) e.preventDefault(); });
    const hash = `win-${kind}`;
    if (this.devUrl) void win.loadURL(`${this.devUrl}#${hash}`);
    else void win.loadFile(path.join(this.rendererDir, 'index.html'), { hash });
    return win;
  }

  /** Push an event to every window of `kinds` whose session scope matches (decided by the caller via `match`). */
  broadcast(channel: string, payload: unknown, kinds: WindowKind[], match: (webContentsId: number) => boolean): void {
    for (const w of this.all()) { const id = w.webContents.id; const k = this.kinds.get(id); if (k && kinds.includes(k) && match(id)) w.webContents.send(channel, payload); }
  }
}
