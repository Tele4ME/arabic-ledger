// Release guard: refuse to package an installer that trusts the committed DEVELOPMENT license key (anyone with the repo could issue licenses).
import fs from 'node:fs';
const src = fs.readFileSync(new URL('../src/main/license/vendorKey.ts', import.meta.url), 'utf8');
if (/VENDOR_PUBLIC_KEY\s*:\s*string\s*=\s*DEV_PUBLIC_KEY/.test(src)) {
  console.error('✗ src/main/license/vendorKey.ts still uses the DEVELOPMENT license key.\n  Generate the vendor key pair (node tools/license-issuer/license-tool.mjs keygen), keep the private key offline and paste the public key into VENDOR_PUBLIC_KEY.');
  process.exit(1);
}
console.log('✓ license verification key is not the development key');
