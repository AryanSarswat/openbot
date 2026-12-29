import { clientRuntime } from "./client-runtime";

export const FILE_CHANNEL_QUEUE_BYTES = 256 * 1024;
export const FILE_CHANNEL_LOW_BYTES = 192 * 1024;
const FILE_BYTES_PER_ROUND_TRIP = 192 * 1024;
const ROUND_TRIP_READ_INTERVAL_MS = 1_000;
const SHORTEST_WAIT_MS = 1;
const LATE_TIMER_MS = 100;
const LONGEST_CATCH_UP_MS = 1_000;

export type FileSendPace = (bytes: number) => Promise<void>;

export function createFileSendPace(readRoundTripMs: () => Promise<number | null>): FileSendPace {
  let roundTripMs: number | null = null;
  let readAt = Number.NEGATIVE_INFINITY;
  let nextSendAt = 0;
  let catchUpMs = 0;

  const refreshRoundTrip = async () => {
    const now = performance.now();
    if (now - readAt < ROUND_TRIP_READ_INTERVAL_MS) return;
    readAt = now;
    roundTripMs = await readRoundTripMs().catch(() => null);
  };

  return async (bytes) => {
    await refreshRoundTrip();
    if (roundTripMs === null) return;
    const now = performance.now();
    if (nextSendAt >= now) catchUpMs = 0;
    const sendAt = Math.max(nextSendAt, now - catchUpMs);
    nextSendAt = sendAt + (bytes * roundTripMs) / FILE_BYTES_PER_ROUND_TRIP;
    if (sendAt - now < SHORTEST_WAIT_MS) return;
    await new Promise<void>((resolve) => clientRuntime.setTimeout(resolve, sendAt - now));
    const lateMs = performance.now() - sendAt;
    if (lateMs > LATE_TIMER_MS) catchUpMs = Math.min(lateMs, LONGEST_CATCH_UP_MS);
  };
}

export function candidatePairRoundTripMs(pair: { currentRoundTripTime?: unknown } | null | undefined): number | null {
  const milliseconds = Number(pair?.currentRoundTripTime) * 1_000;
  return milliseconds > 0 ? milliseconds : null;
}
