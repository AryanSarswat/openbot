import { clientRuntime } from "./client-runtime";

export const FILE_CHANNEL_QUEUE_BYTES = 256 * 1024;
export const FILE_CHANNEL_LOW_BYTES = 192 * 1024;
const FILE_BYTES_PER_ROUND_TRIP = 192 * 1024;
const ROUND_TRIP_READ_INTERVAL_MS = 1_000;
const SHORTEST_WAIT_MS = 1;
const IDLE_GAP_MS = 100;
const LONGEST_CATCH_UP_MS = 1_000;

export interface FileSendPace {
  waitForTurn(bytes: number): Promise<void>;
  endWaits(): void;
}

export function createFileSendPace(
  readRoundTripMs: () => Promise<number | null>,
  timersRun: () => boolean = () => true,
): FileSendPace {
  let roundTripMs: number | null = null;
  let reading: Promise<void> | null = null;
  let readAt = Number.NEGATIVE_INFINITY;
  let nextSendAt = 0;
  let lastTurnAt = 0;
  let catchUpMs = 0;
  const waits = new Set<() => void>();

  const refreshRoundTrip = async () => {
    if (!reading) {
      const now = performance.now();
      if (now - readAt < ROUND_TRIP_READ_INTERVAL_MS) return;
      readAt = now;
      reading = readRoundTripMs()
        .catch(() => null)
        .then((value) => {
          roundTripMs = value;
          reading = null;
        });
    }
    await reading;
  };

  const waitUntil = (sendAt: number) =>
    new Promise<void>((resolve) => {
      const end = () => {
        clientRuntime.clearTimeout(timer);
        waits.delete(end);
        resolve();
      };
      const timer = clientRuntime.setTimeout(end, sendAt - performance.now());
      waits.add(end);
    });

  return {
    async waitForTurn(bytes) {
      await refreshRoundTrip();
      if (roundTripMs === null || !timersRun()) return;
      const now = performance.now();
      if (nextSendAt >= now || now - lastTurnAt > IDLE_GAP_MS) catchUpMs = 0;
      const sendAt = Math.max(nextSendAt, now - catchUpMs);
      nextSendAt = sendAt + (bytes * roundTripMs) / FILE_BYTES_PER_ROUND_TRIP;
      if (sendAt - now >= SHORTEST_WAIT_MS) {
        await waitUntil(sendAt);
        catchUpMs = Math.min(Math.max(0, performance.now() - sendAt), LONGEST_CATCH_UP_MS);
      }
      lastTurnAt = performance.now();
    },
    endWaits() {
      for (const end of [...waits]) end();
    },
  };
}

export function candidatePairRoundTripMs(pair: { currentRoundTripTime?: unknown } | null | undefined): number | null {
  const milliseconds = Number(pair?.currentRoundTripTime) * 1_000;
  return milliseconds > 0 ? milliseconds : null;
}
