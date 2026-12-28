import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

/**
 * The machine code identifies THIS computer for licensing: SHA-256 of the operating system's own machine id (Windows MachineGuid, Linux machine-id,
 * macOS IOPlatformUUID), shown as 4 groups of 4 hex digits. When none of those can be read it falls back to host name + CPU + network adapters,
 * which changes if the adapters change (the vendor then simply issues a new license for the new code).
 */
export type SeedReader = () => string | null;

const run = (cmd: string, args: string[]): string | null => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
};

export const windowsSeed: SeedReader = () => {
  const out = run('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid']);
  return out ? /MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{16,})/.exec(out)?.[1]?.toLowerCase() ?? null : null;
};
export const linuxSeed: SeedReader = () => {
  for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try { const v = fs.readFileSync(f, 'utf8').trim(); if (v.length >= 16) return v.toLowerCase(); } catch { /* try the next */ }
  }
  return null;
};
export const macSeed: SeedReader = () => {
  const out = run('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']);
  return out ? /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]{16,})"/.exec(out)?.[1]?.toLowerCase() ?? null : null;
};
export const fallbackSeed: SeedReader = () => {
  const macs = Object.values(os.networkInterfaces()).flat().filter((n) => n && !n.internal && n.mac && n.mac !== '00:00:00:00:00:00').map((n) => n!.mac).sort();
  return ['fallback', os.hostname(), os.platform(), os.arch(), os.cpus()[0]?.model ?? '', [...new Set(macs)].join(',')].join('|');
};

export function machineSeed(platform: NodeJS.Platform = process.platform, readers: Partial<Record<string, SeedReader>> = {}, fallback: SeedReader = fallbackSeed): string {
  const r = readers[platform] ?? (platform === 'win32' ? windowsSeed : platform === 'darwin' ? macSeed : linuxSeed);
  return r() ?? fallback() ?? 'unknown';
}

export function machineCodeFromSeed(seed: string): string {
  const h = createHash('sha256').update(`arabic-ledger/machine/v1|${seed}`).digest('hex').slice(0, 16).toUpperCase();
  return `${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}`;
}

let cached: string | null = null;
export const currentMachineCode = (): string => (cached ??= machineCodeFromSeed(machineSeed()));
