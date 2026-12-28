import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';   // Crockford base32 — no I L O U, sorts lexicographically

let lastTime = -1;
let lastRand: number[] = [];

/** 26-char ULID: 48-bit ms timestamp + 80-bit randomness. Monotonic inside one process (same-ms ids still sort in creation order). */
export function ulid(now: number = Date.now()): string {
  if (now <= lastTime) {
    now = lastTime;                                    // clock stepped back → keep ordering, never reuse a value
    for (let i = 15; i >= 0; i--) {                    // increment the 80-bit random part (16 × 5-bit digits)
      const next = (lastRand[i] ?? 0) + 1;
      if (next < 32) { lastRand[i] = next; break; }
      lastRand[i] = 0;
    }
  } else {
    lastTime = now;
    const bytes = randomBytes(16);
    lastRand = Array.from(bytes, (b) => b & 31);
  }
  let t = now, ts = '';
  for (let i = 0; i < 10; i++) { ts = ALPHABET[t % 32] + ts; t = Math.floor(t / 32); }
  return ts + lastRand.map((n) => ALPHABET[n]).join('');
}

export const isUlid = (s: unknown): s is string => typeof s === 'string' && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(s);
