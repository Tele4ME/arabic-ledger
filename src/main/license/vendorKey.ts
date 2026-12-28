/**
 * The vendor's PUBLIC license-verification key (Ed25519, SPKI DER, base64). Only the vendor's private key can produce a license the app accepts.
 *
 * DEV_PUBLIC_KEY pairs with tools/license-issuer/dev-keys/dev-private.pem, which is committed so developers and tests can issue licenses.
 * It must NEVER ship. Before building an installer:
 *   1. node tools/license-issuer/license-tool.mjs keygen --out <somewhere outside the repo>      (keep the private key offline, back it up)
 *   2. replace the value of VENDOR_PUBLIC_KEY below with the printed public key.
 * `npm run dist` runs scripts/check-license-key.mjs and refuses to package while VENDOR_PUBLIC_KEY is still the development key.
 */
export const DEV_PUBLIC_KEY = 'MCowBQYDK2VwAyEAIS1W5YXRXdW74jcWtx9b1jNC7Ov4VvBJAVRbaIXPEWU=';

export const VENDOR_PUBLIC_KEY: string = DEV_PUBLIC_KEY;
