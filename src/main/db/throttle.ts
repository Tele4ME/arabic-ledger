/**
 * Wrong-passphrase lockout for the unlock window: 1 s, 2 s, 4 s … capped at 30 s, plus a hard stop after `maxFailures` in a row
 * (the window must be reopened, i.e. the program restarted). The delay is applied by the CALLER before it answers, so a script that
 * hammers the IPC channel is slowed down the same way as a person. (Offline guessing against the key file is limited by scrypt, not by this.)
 */
export class AttemptThrottle {
  private failures = 0;
  constructor(private readonly maxFailures = 10, private readonly baseMs = 1000, private readonly capMs = 30_000) {}
  get count(): number { return this.failures; }
  get locked(): boolean { return this.failures >= this.maxFailures; }
  /** Milliseconds to wait before answering the failure that was just recorded. */
  fail(): number { this.failures++; return Math.min(this.capMs, this.baseMs * 2 ** (this.failures - 1)); }
  success(): void { this.failures = 0; }
}
