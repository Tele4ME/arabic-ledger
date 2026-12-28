import { BrowserWindow } from 'electron';

/**
 * HTML → PDF with Chromium's own text shaper, so Arabic joins and bidi are correct (pdfmake/jsPDF get this wrong).
 * The window is hidden, sandboxed, has JavaScript disabled and no preload; fonts are embedded in the HTML as data: URIs.
 */
export async function renderPdf(html: string): Promise<Buffer> {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false, contextIsolation: true, nodeIntegration: false, webSecurity: true } });
  try {
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    await win.loadURL(`data:text/html;charset=utf-8;base64,${Buffer.from(html, 'utf8').toString('base64')}`);
    await new Promise((r) => setTimeout(r, 150));      // let the embedded data: fonts decode before the page is captured
    return await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true, preferCSSPageSize: true });
  } finally { win.destroy(); }
}
