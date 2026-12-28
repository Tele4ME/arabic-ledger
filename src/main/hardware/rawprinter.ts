import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { LedgerError } from '../services/errors';

export type Run = (cmd: string, args: string[]) => Promise<void>;
const defaultRun: Run = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, { timeout: 15_000, windowsHide: true }, (e, _o, err) => (e ? rej(new Error(String(err || e.message))) : res())));

/** Windows: write RAW bytes to a print queue through winspool.drv (the only way to send a drawer pulse through the printer driver). */
export const WIN_RAW_SCRIPT = `param([string]$Printer,[string]$File)
$src = @"
using System; using System.Runtime.InteropServices;
public class RawPrn {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public class DOCINFO { public string pDocName; public string pOutputFile; public string pDataType; }
  [DllImport("winspool.drv", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool OpenPrinter(string n, out IntPtr h, IntPtr d);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool ClosePrinter(IntPtr h);
  [DllImport("winspool.drv", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool StartDocPrinter(IntPtr h, int l, [In] DOCINFO d);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool EndDocPrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool StartPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool EndPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool WritePrinter(IntPtr h, byte[] b, int c, out int w);
  public static void Send(string printer, byte[] bytes) {
    IntPtr h; if (!OpenPrinter(printer, out h, IntPtr.Zero)) throw new Exception("Cannot open printer " + printer);
    try { var di = new DOCINFO { pDocName = "Arabic Ledger", pDataType = "RAW" };
      if (!StartDocPrinter(h, 1, di)) throw new Exception("StartDoc failed"); StartPagePrinter(h);
      int w; WritePrinter(h, bytes, bytes.Length, out w); EndPagePrinter(h); EndDocPrinter(h); } finally { ClosePrinter(h); } } }
"@
Add-Type -TypeDefinition $src
[RawPrn]::Send($Printer, [System.IO.File]::ReadAllBytes($File))
`;

/** What to run to send `file` as raw bytes to printer queue `printer` on this OS. Arguments are passed as an array (never through a shell). */
export function rawCommand(platform: NodeJS.Platform, printer: string, file: string, scriptPath: string): { cmd: string; args: string[] } {
  if (platform === 'win32') return { cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Printer', printer, '-File', file] };
  return { cmd: 'lp', args: ['-d', printer, '-o', 'raw', file] };
}

export type RawTarget = { printer: string } | { serial: string };

/** Sends bytes to a printer queue or a serial port. `run` / `platform` are injectable so the command construction is tested without hardware. */
export async function sendRaw(bytes: Uint8Array, target: RawTarget, o: { run?: Run; platform?: NodeJS.Platform; tmpDir?: string } = {}): Promise<void> {
  const platform = o.platform ?? process.platform;
  if ('serial' in target) {
    if (!/^(COM\d{1,3}|\/dev\/[A-Za-z0-9_.-]{1,40})$/.test(target.serial)) throw new LedgerError('LEDGER_INVALID_INPUT', 'Invalid serial port');
    const dev = platform === 'win32' ? `\\\\.\\${target.serial}` : target.serial;
    try { fs.writeFileSync(dev, bytes); } catch (e) { throw new LedgerError('LEDGER_BAD_STATE', `Cannot write to ${target.serial}: ${(e as Error).message}`); }
    return;
  }
  if (!target.printer) throw new LedgerError('LEDGER_BAD_STATE', 'No receipt printer is selected');
  const dir = fs.mkdtempSync(path.join(o.tmpDir ?? os.tmpdir(), 'al-raw-'));
  try {
    const file = path.join(dir, 'job.bin'); fs.writeFileSync(file, bytes);
    let script = '';
    if (platform === 'win32') { script = path.join(dir, 'raw.ps1'); fs.writeFileSync(script, WIN_RAW_SCRIPT, 'utf8'); }
    const { cmd, args } = rawCommand(platform, target.printer, file, script);
    try { await (o.run ?? defaultRun)(cmd, args); } catch (e) { throw new LedgerError('LEDGER_BAD_STATE', `Printer command failed: ${(e as Error).message}`); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
