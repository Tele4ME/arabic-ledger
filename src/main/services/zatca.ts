/**
 * ZATCA (Saudi e-invoicing) — DRAFT. Phase 1 QR is implemented; Phase 2 is a task list (F-1…F-5).
 * Phase 1 QR = Base64 of TLV records: tag(1 byte) | length(1 byte) | UTF-8 value.
 */
export interface ZatcaQrInput {
  sellerName: string;
  vatNumber: string;
  timestampIso: string;   // e.g. 2026-11-28T10:30:00Z
  totalWithVat: string;   // decimal string, e.g. "115.00"
  vatAmount: string;      // e.g. "15.00"
}

function tlv(tag: number, value: string): Buffer {
  const v = Buffer.from(value, 'utf8');
  if (v.length > 255) throw new Error(`ZATCA TLV value for tag ${tag} exceeds 255 bytes`);
  return Buffer.concat([Buffer.from([tag, v.length]), v]);
}

export function buildPhase1Qr(i: ZatcaQrInput): string {
  return Buffer.concat([
    tlv(1, i.sellerName), tlv(2, i.vatNumber), tlv(3, i.timestampIso),
    tlv(4, i.totalWithVat), tlv(5, i.vatAmount)
  ]).toString('base64');
}

// TODO(F-1): UBL 2.1 XML generation for tax / simplified invoices + credit/debit notes
// TODO(F-2): invoice hash chain (PIH) + canonicalization (C14N) + XAdES signing with the CSID key
// TODO(F-3): onboarding — CSR generation, compliance CSID, production CSID, renewal flow before expiry
// TODO(F-4): reporting (simplified, within 24h) + clearance (standard) API client with offline queue
// TODO(F-5): Egypt ETA (JSON + signature) and UAE FTA adapters behind a common EInvoiceProvider interface
