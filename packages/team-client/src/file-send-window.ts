export const SMALLEST_WINDOW_BYTES = 192 * 1024;
const LARGEST_WINDOW_BYTES = 8 * 1024 * 1024;
const QUEUE_DELAY_LIMIT_MS = 15;
const LARGEST_GROWTH = 0.15;
const GROWTH_DELAY_MS = 10;
const RETREAT = 0.8;
const CEILING = 0.9;
const CEILING_MS = 30_000;
const QUIET_AFTER_RETREAT_MS = 2_000;
const ARRIVAL_MATCH = 0.92;
const SLOW_STEPS_BEFORE_TRIM = 4;
const TRIM_HEADROOM = 1.05;
const SAMPLES_PER_STEP = 3;
const LONG_STEP_MS = 400;
const UNCONFIRMED_KEEP_MS = 60_000;

export interface SentFileData {
  transferId: string;
  through: number;
  bytes: number;
  waitingBytes: number;
}

interface SentEntry extends SentFileData {
  total: number;
  at: number;
}

export class FileSendWindow {
  #bytes = SMALLEST_WINDOW_BYTES;
  #sent: SentEntry[] = [];
  #sentTotal = 0;
  #shortestDelayMs = Number.POSITIVE_INFINITY;
  #stepStartedAt = 0;
  #stepFirst: { at: number; total: number } | null = null;
  #stepDelays: number[] = [];
  #slowSteps = 0;
  #ceiling: { bytes: number; at: number } | null = null;

  get bytes(): number {
    return this.#bytes;
  }

  reset(): void {
    this.#bytes = SMALLEST_WINDOW_BYTES;
    this.#shortestDelayMs = Number.POSITIVE_INFINITY;
    this.#slowSteps = 0;
    this.#ceiling = null;
    this.startStep();
  }

  startStep(now = performance.now()): void {
    this.#stepStartedAt = now;
    this.#stepFirst = null;
    this.#stepDelays = [];
  }

  sent(data: SentFileData): void {
    this.#sentTotal += data.bytes;
    this.#sent.push({ ...data, total: this.#sentTotal, at: performance.now() });
  }

  confirmed(transferId: string, receivedThrough: number, roundTripMs: number): void {
    const now = performance.now();
    const entry = this.#sent.findLast((sent) => sent.transferId === transferId && sent.through <= receivedThrough);
    if (!entry) return;
    this.#sent = this.#sent.filter(
      (sent) =>
        now - sent.at < UNCONFIRMED_KEEP_MS && (sent.transferId !== transferId || sent.through > receivedThrough),
    );
    const delayMs = now - entry.at;
    this.#shortestDelayMs = Math.min(this.#shortestDelayMs, delayMs);
    if (entry.at < this.#stepStartedAt) return;
    if (!this.#stepFirst) {
      this.#stepFirst = { at: now, total: entry.total };
      return;
    }
    const spanMs = now - this.#stepFirst.at;
    const arrivedPerMs = Math.max(1, (entry.total - this.#stepFirst.total) / Math.max(1, spanMs));
    const sendQueueMs = Math.max(0, entry.waitingBytes - entry.bytes) / arrivedPerMs;
    this.#stepDelays.push(delayMs - this.#shortestDelayMs - sendQueueMs);
    if (this.#stepDelays.length < SAMPLES_PER_STEP && spanMs < LONG_STEP_MS) return;
    if (spanMs < this.#shortestDelayMs) return;
    this.#endStep(now, arrivedPerMs, this.#bytes / roundTripMs);
  }

  #endStep(now: number, arrivedPerMs: number, wantedPerMs: number): void {
    const queueDelayMs = Math.min(...this.#stepDelays.slice(-SAMPLES_PER_STEP));
    const arrivedBytes = arrivedPerMs * this.#shortestDelayMs;
    if (queueDelayMs > QUEUE_DELAY_LIMIT_MS) {
      this.#ceiling = { bytes: arrivedBytes, at: now };
      this.#resize(arrivedBytes * RETREAT);
    } else if (arrivedPerMs < wantedPerMs * ARRIVAL_MATCH) {
      this.#slowSteps += 1;
      if (this.#slowSteps >= SLOW_STEPS_BEFORE_TRIM) this.#resize(Math.min(this.#bytes, arrivedBytes * TRIM_HEADROOM));
    } else if (!this.#ceiling || now - this.#ceiling.at >= QUIET_AFTER_RETREAT_MS) {
      const grown = this.#bytes * (1 + Math.min(LARGEST_GROWTH, GROWTH_DELAY_MS / this.#shortestDelayMs));
      const limited = this.#ceiling && now - this.#ceiling.at < CEILING_MS;
      this.#resize(
        limited && this.#ceiling ? Math.max(this.#bytes, Math.min(grown, this.#ceiling.bytes * CEILING)) : grown,
      );
    }
    this.startStep(now);
  }

  #resize(bytes: number): void {
    this.#bytes = Math.min(LARGEST_WINDOW_BYTES, Math.max(SMALLEST_WINDOW_BYTES, bytes));
    this.#slowSteps = 0;
  }
}
