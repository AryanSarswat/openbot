const WINDOW_MOVE_BACK_MAX = 3;
const WINDOW_MOVE_BACK_PERIOD_MS = 1_000;

export class RateLimit {
  readonly #max: number;
  readonly #periodMs: number;
  #times: number[] = [];

  constructor(max: number, periodMs: number) {
    this.#max = max;
    this.#periodMs = periodMs;
  }

  allow(): boolean {
    const now = Date.now();
    this.#times = this.#times.filter((time) => now - time < this.#periodMs);
    if (this.#times.length >= this.#max) return false;
    this.#times.push(now);
    return true;
  }

  reset(): void {
    this.#times = [];
  }
}

export function windowMoveBackLimit(): RateLimit {
  return new RateLimit(WINDOW_MOVE_BACK_MAX, WINDOW_MOVE_BACK_PERIOD_MS);
}
