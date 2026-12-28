import { createPublicKey, verify } from 'node:crypto';

export interface LicensePayload {
  v: 1; product: 'arabic-ledger'; id: string; customer: string;
  /** machine code the license is bound to, e.g. 1A2B-3C4D-5E6F-7A8B */
  machine: string;
  /** module ids (PluginManifest.licenseFeature) the license includes; the core is always included */
  features: string[];
  tier: string;
  issued: string;                 // YYYY-MM-DD
  expires: string | null;         // last valid day, YYYY-MM-DD; null = perpetual
}
export type LicenseProblem = 'LICENSE_MALFORMED' | 'LICENSE_SIGNATURE' | 'LICENSE_MACHINE' | 'LICENSE_PRODUCT' | 'LICENSE_VERSION';
export type Verified = { ok: true; payload: LicensePayload } | { ok: false; problem: LicenseProblem; detail?: string };

const MACHINE = /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FEATURE = /^[a-z][a-z0-9_]{1,30}$/;

/** Accepts the armored file as emailed or pasted (header/footer optional, any whitespace). Returns the two base64url parts. */
export function splitLicense(text: string): { body: string; sig: string } | null {
  // e-mail clients wrap long lines: drop the armor and ALL whitespace first
  const compact = String(text ?? '').replace(/-----(BEGIN|END) ARABIC LEDGER LICENSE-----/g, '').replace(/\s+/g, '');
  const m = /^([A-Za-z0-9_-]{20,})\.([A-Za-z0-9_-]{40,})$/.exec(compact);
  return m ? { body: m[1]!, sig: m[2]! } : null;
}

/** Checks the signature, the product/version and that the license belongs to THIS machine. Expiry is the service's business (trial/grace/read-only). */
export function verifyLicense(text: string, publicKeyB64: string, machineCode: string): Verified {
  const parts = splitLicense(text);
  if (!parts) return { ok: false, problem: 'LICENSE_MALFORMED' };
  let valid = false;
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeyB64, 'base64'), format: 'der', type: 'spki' });
    valid = verify(null, Buffer.from(parts.body, 'ascii'), key, Buffer.from(parts.sig, 'base64url'));
  } catch { valid = false; }
  if (!valid) return { ok: false, problem: 'LICENSE_SIGNATURE' };
  let p: Partial<LicensePayload>;
  try { p = JSON.parse(Buffer.from(parts.body, 'base64url').toString('utf8')) as Partial<LicensePayload>; } catch { return { ok: false, problem: 'LICENSE_MALFORMED' }; }
  if (p.product !== 'arabic-ledger') return { ok: false, problem: 'LICENSE_PRODUCT' };
  if (p.v !== 1) return { ok: false, problem: 'LICENSE_VERSION', detail: String(p.v) };
  const shape = typeof p.id === 'string' && typeof p.customer === 'string' && typeof p.machine === 'string' && MACHINE.test(p.machine)
    && Array.isArray(p.features) && p.features.every((f) => typeof f === 'string' && FEATURE.test(f)) && typeof p.tier === 'string'
    && typeof p.issued === 'string' && DATE.test(p.issued) && (p.expires === null || (typeof p.expires === 'string' && DATE.test(p.expires)));
  if (!shape) return { ok: false, problem: 'LICENSE_MALFORMED' };
  if (p.machine !== machineCode.toUpperCase()) return { ok: false, problem: 'LICENSE_MACHINE', detail: p.machine };
  return { ok: true, payload: p as LicensePayload };
}
