/**
 * One sync at a time, fed by several trigger sources with their own debounce.
 * A burst of the same trigger extends the wait (up to maxDebounceMs so continuous
 * edits still flush); a slower trigger never postpones an earlier armed run.
 * Triggers that land mid-sync keep the fastest pending trigger and reschedule
 * through its debounce afterwards, so the engine's own writes settle before the
 * follow-up run.
 */
export type Trigger = 'startup' | 'fs' | 'remote' | 'poll';
export type RunResult = 'ok' | 'busy';

export const DEFAULT_DEBOUNCE: Record<Trigger, number> = { startup: 0, fs: 2000, remote: 500, poll: 0 };

const DEFAULT_MAX_DEBOUNCE_MS = 20_000;
const DEFAULT_MAX_BUSY_RETRY_MS = 30_000;

export interface SchedulerOptions {
  debounceMs?: Partial<Record<Trigger, number>>;
  /** Maximum total debounce window for continuous bursts of the same trigger (default 20 s). */
  maxDebounceMs?: number;
  /** Initial delay before retrying when run() reports the vault is locked elsewhere (default 2000). */
  busyRetryMs?: number;
  /** Maximum backoff delay when vault stays busy (default 30 s). */
  maxBusyRetryMs?: number;
  onError?: (err: unknown) => void;
}

export class SyncScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private armedAt = Infinity;
  private armedReason: Trigger | null = null;
  private firstArmedAt = 0;
  private busyAttempt = 0;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollMs: number | null = null;
  private syncing = false;
  private pending: Trigger | null = null;
  private stopped = false;
  private inflight: Promise<void> = Promise.resolve();

  constructor(
    private readonly run: (reason: Trigger) => Promise<RunResult>,
    private readonly opts: SchedulerOptions = {}
  ) {}

  get isSyncing(): boolean {
    return this.syncing;
  }

  trigger(reason: Trigger): void {
    if (this.stopped) return;
    if (this.syncing) {
      if (!this.pending || this.delayFor(reason) < this.delayFor(this.pending)) {
        this.pending = reason;
      }
      return;
    }
    this.arm(this.delayFor(reason), reason);
  }

  setPollInterval(ms: number): void {
    if (this.pollTimer && this.pollMs === ms) return; // unchanged: don't reset the countdown
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollMs = this.stopped ? null : ms;
    this.pollTimer = this.stopped ? null : setInterval(() => this.trigger('poll'), ms);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.timer = null;
    this.armedAt = Infinity;
    this.armedReason = null;
    this.pollTimer = null;
    this.pollMs = null;
    this.pending = null;
    await this.inflight;
  }

  private delayFor(reason: Trigger): number {
    return this.opts.debounceMs?.[reason] ?? DEFAULT_DEBOUNCE[reason];
  }

  private arm(delay: number, reason: Trigger): void {
    const now = Date.now();
    const maxCap = this.opts.maxDebounceMs ?? DEFAULT_MAX_DEBOUNCE_MS;
    let targetAt = now + delay;

    if (this.timer) {
      if (reason === this.armedReason && delay > 0) {
        // Extend debounce for bursts of the same trigger, capped at firstArmedAt + maxCap.
        targetAt = Math.min(targetAt, this.firstArmedAt + maxCap);
        if (targetAt <= this.armedAt) return;
      } else if (this.armedAt <= targetAt) {
        return; // an earlier (or equally early) run is already armed
      }
      clearTimeout(this.timer);
    } else {
      this.firstArmedAt = now;
    }

    const wait = Math.max(0, targetAt - now);
    this.armedAt = targetAt;
    this.armedReason = reason;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.armedAt = Infinity;
      this.armedReason = null;
      this.inflight = this.execute(reason);
    }, wait);
  }

  private async execute(reason: Trigger): Promise<void> {
    if (this.stopped) return;
    this.syncing = true;
    let result: RunResult = 'ok';
    try {
      result = await this.run(reason);
    } catch (err) {
      this.opts.onError?.(err);
    } finally {
      this.syncing = false;
    }
    if (this.stopped) return;
    if (result === 'busy') {
      this.pending = null;
      const base = this.opts.busyRetryMs ?? 2000;
      const max = this.opts.maxBusyRetryMs ?? DEFAULT_MAX_BUSY_RETRY_MS;
      const delay = Math.min(max, base * 2 ** this.busyAttempt++);
      this.arm(delay, reason);
      return;
    }
    this.busyAttempt = 0;
    if (this.pending) {
      const next = this.pending;
      this.pending = null;
      this.arm(this.delayFor(next), next);
    }
  }
}
