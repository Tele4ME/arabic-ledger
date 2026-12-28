/** Thin client for the main-process API. Throws Error(message) so UI code can use try/catch. */
export class ApiError extends Error { constructor(public code: string, message: string) { super(message); } }

export async function call<T = any>(channel: string, payload?: unknown): Promise<T> {
  const r = await window.ledger.invoke<T>(`ledger:${channel}`, payload);
  if (!r.ok) {
    if (r.error.code === 'LEDGER_UNAUTHENTICATED') window.dispatchEvent(new Event('ledger:locked')); // idle auto-lock → back to sign-in
    if (r.error.code === 'LEDGER_READ_ONLY') {
      window.dispatchEvent(new Event('ledger:license-changed'));            // refresh the banner
      const ar = (() => { try { return localStorage.getItem('lang') !== 'en'; } catch { return true; } })();
      throw new ApiError(r.error.code, ar ? 'البرنامج في وضع القراءة فقط (انتهت التجربة أو الترخيص، أو ساعة الجهاز غير صحيحة). يمكنك العرض والتصدير والنسخ الاحتياطي. راجع الإعدادات ← الترخيص.' : r.error.message);
    }
    throw new ApiError(r.error.code, r.error.message);
  }
  return r.data;
}
