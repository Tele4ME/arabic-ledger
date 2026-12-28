#!/usr/bin/env node
/**
 * Arabic Ledger — vendor license tool (offline, no dependencies, Node >= 18).
 *
 *   node license-tool.mjs keygen  [--out keys]                          create the vendor signing key pair (once; keep the private key OFFLINE)
 *   node license-tool.mjs issue   --key <private.pem> --machine XXXX-XXXX-XXXX-XXXX --customer "Name"
 *                                 [--features restaurant,factory] [--tier standard] [--expires 2027-12-31 | --perpetual] [--out license.lic]
 *   node license-tool.mjs sign-update --key <private.pem> --installer ArabicLedger-Setup-0.12.0.exe --version 0.12.0 [--platform win32] [--min-version 0.8.0]
 *                                 [--notes-ar "…"] [--notes-en "…"] [--out ArabicLedger-0.12.0.alupdate]   signed offline-update manifest (put it next to the installer)
 *   node license-tool.mjs inspect <license.lic> [--pub <public.txt>]    show a license; verify it when a public key is given
 *
 * File format (must stay identical to src/main/license/format.ts — tests/license.test.ts runs this tool against the application):
 *   -----BEGIN ARABIC LEDGER LICENSE-----
 *   <base64url(JSON payload)>.<base64url(Ed25519 signature over the ASCII bytes of the first part)>
 *   -----END ARABIC LEDGER LICENSE-----
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const BEGIN = '-----BEGIN ARABIC LEDGER LICENSE-----', END = '-----END ARABIC LEDGER LICENSE-----';
const MACHINE = /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/;
const b64u = (b) => Buffer.from(b).toString('base64url');

function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2); if (['perpetual'].includes(k)) o[k] = true; else o[k] = argv[++i]; } else o._.push(a);
  }
  return o;
}
const die = (m) => { console.error('error: ' + m); process.exit(1); };

function keygen(o) {
  const dir = path.resolve(o.out ?? 'keys');
  fs.mkdirSync(dir, { recursive: true });
  const priv = path.join(dir, 'vendor-private.pem'), pub = path.join(dir, 'vendor-public.txt');
  if (fs.existsSync(priv) || fs.existsSync(pub)) die(`${dir} already has a key pair — refusing to overwrite (that would orphan every license you issued)`);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  fs.writeFileSync(priv, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  fs.writeFileSync(pub, spki + '\n');
  console.log(`private key (keep OFFLINE, back it up, never commit it): ${priv}\npublic key  (paste into src/main/license/vendorKey.ts as VENDOR_PUBLIC_KEY):\n${spki}`);
}

function issue(o) {
  if (!o.key || !o.machine || !o.customer) die('--key, --machine and --customer are required');
  const machine = String(o.machine).toUpperCase().trim();
  if (!MACHINE.test(machine)) die('machine code must look like 1A2B-3C4D-5E6F-7A8B (copy it from Settings → License)');
  if (!o.perpetual && !/^\d{4}-\d{2}-\d{2}$/.test(o.expires ?? '')) die('give --expires YYYY-MM-DD or --perpetual');
  if (o.perpetual && o.expires) die('--perpetual and --expires are mutually exclusive');
  const features = (o.features ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const f of features) if (!/^[a-z][a-z0-9_]{1,30}$/.test(f)) die(`bad feature "${f}"`);
  const now = new Date();
  const payload = {
    v: 1, product: 'arabic-ledger', id: 'LIC-' + now.toISOString().slice(0, 10).replaceAll('-', '') + '-' + Math.random().toString(16).slice(2, 8).toUpperCase(),
    customer: String(o.customer).slice(0, 120), machine, features, tier: o.tier ?? 'standard', issued: now.toISOString().slice(0, 10), expires: o.perpetual ? null : o.expires
  };
  const body = b64u(JSON.stringify(payload));
  const sig = b64u(sign(null, Buffer.from(body, 'ascii'), createPrivateKey(fs.readFileSync(o.key))));
  const text = `${BEGIN}\n${body}.${sig}\n${END}\n`;
  const out = o.out ?? `license-${payload.id}.lic`;
  fs.writeFileSync(out, text);
  console.log(`issued ${payload.id} for ${payload.customer} (machine ${machine}, ${payload.expires ? 'expires ' + payload.expires : 'perpetual'}, features: ${features.join(', ') || 'core only'}) → ${out}`);
}

const UPDATE_BEGIN = '-----BEGIN ARABIC LEDGER UPDATE-----', UPDATE_END = '-----END ARABIC LEDGER UPDATE-----', UPDATE_DOMAIN = 'ARABIC-LEDGER-UPDATE-1.';
function signUpdate(o) {
  if (!o.key || !o.installer || !o.version) die('--key, --installer and --version are required');
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(o.version)) die('--version must look like 0.12.0');
  if (o['min-version'] && !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(o['min-version'])) die('--min-version must look like 0.8.0');
  const platform = o.platform ?? 'win32'; if (!['win32', 'darwin', 'linux'].includes(platform)) die('--platform must be win32, darwin or linux');
  const bytes = fs.readFileSync(o.installer);
  const payload = { v: 1, product: 'arabic-ledger', version: o.version, platform, file: path.basename(o.installer), sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length,
    ...(o['min-version'] ? { minVersion: o['min-version'] } : {}), released: new Date().toISOString().slice(0, 10), notes: { ar: o['notes-ar'] ?? '', en: o['notes-en'] ?? '' } };
  const body = b64u(JSON.stringify(payload));
  const sig = b64u(sign(null, Buffer.from(UPDATE_DOMAIN + body, 'ascii'), createPrivateKey(fs.readFileSync(o.key))));
  const out = o.out ?? path.join(path.dirname(o.installer), `ArabicLedger-${o.version}-${platform}.alupdate`);
  fs.writeFileSync(out, `${UPDATE_BEGIN}\n${body}.${sig}\n${UPDATE_END}\n`);
  console.log(`signed update ${o.version} (${platform}) sha256 ${payload.sha256.slice(0, 16)}… → ${out}\nCopy BOTH files, side by side, to the customer (USB stick).`);
}

function inspect(o) {
  const file = o._[1]; if (!file) die('usage: inspect <license.lic> [--pub public.txt]');
  const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(fs.readFileSync(file, 'utf8').replace(BEGIN, '').replace(END, '').replace(/\s+/g, ''));
  if (!m) die('not a license file');
  console.log(JSON.stringify(JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')), null, 2));
  if (o.pub) {
    const key = createPublicKey({ key: Buffer.from(fs.readFileSync(o.pub, 'utf8').trim(), 'base64'), format: 'der', type: 'spki' });
    console.log(verify(null, Buffer.from(m[1], 'ascii'), key, Buffer.from(m[2], 'base64url')) ? 'signature: VALID' : 'signature: INVALID');
  }
}

const o = args(process.argv.slice(2));
const cmds = { keygen, issue, 'sign-update': signUpdate, inspect };
if (!cmds[o._[0]]) { console.log('commands: keygen | issue | sign-update | inspect — see the header of this file'); process.exit(o._[0] ? 1 : 0); }
cmds[o._[0]](o);
