import { isString } from "@openbot/contracts/runtime-values";
import {
  decodeTeamProtocolV2FileChunk,
  decodeTeamProtocolV2FileControlFrame,
} from "@openbot/contracts/team-protocol/v2";
import { clientRuntime } from "./client-runtime";
import { FileSendWindow } from "./file-send-window";

export const FILE_CHANNEL_QUEUE_BYTES = 256 * 1024;
export const FILE_CHANNEL_LOW_BYTES = 192 * 1024;
const ROUND_TRIP_READ_INTERVAL_MS = 1_000;
const SHORTEST_WAIT_MS = 1;
const IDLE_GAP_MS = 100;
const LONGEST_CATCH_UP_MS = 1_000;
const FORGET_PATH_MS = 10_000;

export interface FileSendPace {
  waitForTurn(bytes: number): Promise<void>;
  sent(chunk: ArrayBuffer, waitingBytes: number): void;
  received(data: string | ArrayBuffer): void;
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
  const sendWindow = new FileSendWindow();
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
      const idleMs = now - lastTurnAt;
      if (nextSendAt >= now || idleMs > IDLE_GAP_MS) catchUpMs = 0;
      if (idleMs > FORGET_PATH_MS) sendWindow.reset();
      else if (idleMs > IDLE_GAP_MS && nextSendAt < now) sendWindow.startStep(now);
      const sendAt = Math.max(nextSendAt, now - catchUpMs);
      nextSendAt = sendAt + (bytes * roundTripMs) / sendWindow.bytes;
      if (sendAt - now >= SHORTEST_WAIT_MS) {
        await waitUntil(sendAt);
        catchUpMs = Math.min(Math.max(0, performance.now() - sendAt), LONGEST_CATCH_UP_MS);
      }
      lastTurnAt = performance.now();
    },
    sent(chunk, waitingBytes) {
      const data = roundTripMs === null ? null : decoded(() => decodeTeamProtocolV2FileChunk(chunk));
      if (!data) return;
      const bytes = data.bytes.byteLength;
      sendWindow.sent({ transferId: data.transferId, through: data.offset + bytes, bytes, waitingBytes });
    },
    received(data) {
      if (roundTripMs === null || !isString(data)) return;
      const frame = decoded(() => decodeTeamProtocolV2FileControlFrame(data));
      if (frame?.type === "file-ack") sendWindow.confirmed(frame.transferId, frame.receivedThrough, roundTripMs);
    },
    endWaits() {
      for (const end of [...waits]) end();
    },
  };
}

function decoded<Frame>(decode: () => Frame): Frame | null {
  try {
    return decode();
  } catch {
    return null;
  }
}

export function candidatePairRoundTripMs(pair: { currentRoundTripTime?: unknown } | null | undefined): number | null {
  const milliseconds = Number(pair?.currentRoundTripTime) * 1_000;
  return milliseconds > 0 ? milliseconds : null;
}
