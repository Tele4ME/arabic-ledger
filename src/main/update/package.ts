import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LedgerError } from '../services/errors';

/**
 * Offline update package = a signed manifest (`*.alupdate`) next to the installer it describes. The vendor signs the manifest with the same
 * Ed25519 key as licenses but over a DIFFERENT message ("ARABIC-LEDGER-UPDATE-1." + payload), so a license can never be replayed as an update.
 * The manifest carries the installer's SHA-256 and size: a swapped or damaged installer is refused before it is ever started.
 *
 *   -----BEGIN ARABIC LEDGER UPDATE-----
 *   <base64url(JSON)>.<base64url(Ed25519 signature)>
 *   -----END ARABIC LEDGER UPDATE-----
 * Must stay identical to `sign-update` in tools/license-issuer/license-tool.mjs (tests/installer-update.test.ts runs the tool against this code).
 */
export const UPDATE_BEGIN = '-----BEGIN ARABIC LEDGER UPDATE-----', UPDATE_END = '-----END ARABIC LEDGER UPDATE-----';
export const UPDATE_DOMAIN = 'ARABIC-LEDGER-UPDATE-1.';

export interface UpdatePayload {
  v: 1; product: 'arabic-ledger'; version: string; platform: NodeJS.Platform; file: string; sha256: string; size: number;
  /** Oldest installed version that may update directly to this one (older ones must install an intermediate release first). */
  minVersion?: string; released: string; notes?: { ar?: string; en?: string };
}
export interface UpdatePlan { payload: UpdatePayload; manifestPath: string; installerPath: string; current: string }

const bad = (m: string) => new LedgerError('LEDGER_INVALID_INPUT', m);
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** SemVer ordering incl. pre-releases (0.12.0-rc.1 < 0.12.0). */
export function compareVersions(a: string, b: string): number {
  const pa = SEMVER.exec(a), pb = SEMVER.exec(b);
  if (!pa || !pb) throw bad(`Invalid version: ${!pa ? a : b}`);
  for (let i = 1; i <= 3; i++) { const d = Number(pa[i]) - Number(pb[i]); if (d) return d < 0 ? -1 : 1; }
  if (pa[4] === pb[4]) return 0;
  if (!pa[4]) return 1; if (!pb[4]) return -1;
  const x = pa[4].split('.'), y = pb[4].split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === undefined) return -1; if (y[i] === undefined) return 1;
    const nx = /^\d+$/.test(x[i]!), ny = /^\d+$/.test(y[i]!);
    if (nx && ny) { const d = Number(x[i]) - Number(y[i]); if (d) return d < 0 ? -1 : 1; }
    else if (nx !== ny) return nx ? -1 : 1;
    else if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  }
  return 0;
}

export function readManifest(text: string, publicKeyB64: string): UpdatePayload {
  const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(text.replace(UPDATE_BEGIN, '').replace(UPDATE_END, '').replace(/\s+/g, ''));
  if (!m) throw bad('This is not an Arabic Ledger update file.');
  let ok = false;
  try { ok = verify(null, Buffer.from(UPDATE_DOMAIN + m[1], 'ascii'), createPublicKey({ key: Buffer.from(publicKeyB64, 'base64'), format: 'der', type: 'spki' }), Buffer.from(m[2]!, 'base64url')); } catch { ok = false; }
  if (!ok) throw bad('The update file is not signed by the vendor (damaged or forged). It was not installed.');
  let p: UpdatePayload;
  try { p = JSON.parse(Buffer.from(m[1]!, 'base64url').toString('utf8')) as UpdatePayload; } catch { throw bad('The update file is damaged.'); }
  if (p.v !== 1 || p.product !== 'arabic-ledger' || !SEMVER.test(p.version) || !/^[0-9a-f]{64}$/.test(p.sha256) || !Number.isInteger(p.size) || p.size <= 0 || typeof p.file !== 'string') throw bad('The update file is not valid for this product.');
  if (p.file !== path.basename(p.file) || /[\\/:\u0000]/.test(p.file) || p.file.startsWith('.')) throw bad('The update file names an installer outside its own folder.');
  return p;
}

async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256');
  await new Promise<void>((res, rej) => fs.createReadStream(file).on('data', (c) => h.update(c)).on('end', res).on('error', rej));
  return h.digest('hex');
}

/** Everything that must be true BEFORE anything is backed up or started. Throws a LedgerError with an actionable message. */
export async function planUpdate(manifestPath: string, o: { current: string; platform?: NodeJS.Platform; publicKey: string }): Promise<UpdatePlan> {
  if (!fs.existsSync(manifestPath)) throw new LedgerError('LEDGER_NOT_FOUND', 'The update file was not found (is the drive connected?)');
  if (fs.statSync(manifestPath).size > 64 * 1024) throw bad('This is not an Arabic Ledger update file.');
  const payload = readManifest(fs.readFileSync(manifestPath, 'utf8'), o.publicKey);
  if (payload.platform !== (o.platform ?? process.platform)) throw bad(`This update is for ${payload.platform}, not for this computer.`);
  const c = compareVersions(payload.version, o.current);
  if (c === 0) throw bad(`Version ${o.current} is already installed.`);
  if (c < 0) throw bad(`This update (${payload.version}) is older than the installed version (${o.current}). Downgrades are not allowed because the database may already be upgraded.`);
  if (payload.minVersion && compareVersions(o.current, payload.minVersion) < 0) throw bad(`Install version ${payload.minVersion} (or newer) first; this update cannot upgrade ${o.current} directly.`);
  const installerPath = path.join(path.dirname(manifestPath), payload.file);
  if (!fs.existsSync(installerPath)) throw new LedgerError('LEDGER_NOT_FOUND', `The installer ${payload.file} must be in the same folder as the update file.`);
  if (fs.statSync(installerPath).size !== payload.size) throw bad('The installer file is incomplete or different from the one that was signed. Copy it again.');
  if ((await sha256File(installerPath)) !== payload.sha256) throw bad('The installer file does not match its signature (damaged or replaced). It was not started.');
  return { payload, manifestPath, installerPath, current: o.current };
}
