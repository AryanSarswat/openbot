import { closeSync, mkdirSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  RUNNER_LIMITS,
  type RunnerOutput,
  type RunnerProviderId,
  type RunnerStream,
} from "@openbot/contracts/team-protocol/runner-v1";
import { turnEnd, turnStart } from "./run-protocol";

const LINE_LIMIT_BYTES = 64 * 1024 * 1024;
const NEW_LINE = 10;

export class LineSplitter {
  #held: Buffer[] = [];
  #bytes = 0;

  push(chunk: Buffer): Buffer[] {
    const lines: Buffer[] = [];
    let start = 0;
    for (let end = chunk.indexOf(NEW_LINE); end !== -1; end = chunk.indexOf(NEW_LINE, start)) {
      lines.push(this.#take(chunk.subarray(start, end + 1)));
      start = end + 1;
    }
    if (start < chunk.length) {
      this.#held.push(Buffer.from(chunk.subarray(start)));
      this.#bytes += chunk.length - start;
      if (this.#bytes > LINE_LIMIT_BYTES) lines.push(this.#take(Buffer.alloc(0)));
    }
    return lines;
  }

  rest(): Buffer {
    return this.#take(Buffer.alloc(0));
  }

  #take(end: Buffer): Buffer {
    const line = this.#held.length === 0 ? end : Buffer.concat([...this.#held, end]);
    this.#held = [];
    this.#bytes = 0;
    return line;
  }
}

interface Segment {
  readonly path: string;
  readonly file: number;
  bytes: number;
  lastSeq: number;
}

interface JournalEntry {
  readonly seq: number;
  readonly stream: RunnerStream;
  readonly segment: Segment;
  readonly offset: number;
  readonly length: number;
}

interface ThreadRun {
  readonly messages: Set<string>;
  readonly startSeq: number;
  endSeq: number | null;
}

export class ProcessJournal {
  readonly #provider: RunnerProviderId;
  readonly #folder: string;
  readonly #threads = new Map<string, ThreadRun>();
  #entries: JournalEntry[] = [];
  #segments: Segment[] = [];
  #nextSeq = 1;
  #seen = 0;
  #sent = 0;
  #prologueEnd: number | null = null;
  #unseenBytes = 0;
  #closed = false;

  constructor(folder: string, provider: RunnerProviderId) {
    this.#folder = folder;
    this.#provider = provider;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  }

  get seen(): number {
    return this.#seen;
  }

  get sent(): number {
    return this.#sent;
  }

  get last(): number {
    return this.#nextSeq - 1;
  }

  get unseenBytes(): number {
    return this.#unseenBytes;
  }

  get turnOpen(): boolean {
    return [...this.#threads.values()].some((run) => run.endSeq === null);
  }

  get unseenTurn(): boolean {
    return [...this.#threads.values()].some((run) => run.endSeq === null || run.endSeq > this.#seen);
  }

  messages(): string[] {
    return [...this.#threads.values()].flatMap((run) => [...run.messages]).slice(-RUNNER_LIMITS.runMessages);
  }

  input(line: Buffer): void {
    const start = turnStart(this.#provider, line.toString("utf8"));
    if (start) this.#startTurn(start.thread, start.message);
    this.#append("stdin", line);
  }

  output(stream: "stdout" | "stderr", line: Buffer): void {
    if (this.#closed || line.length === 0) return;
    this.#append(stream, line);
    if (stream !== "stdout") return;
    const thread = turnEnd(this.#provider, line.subarray(0, 65_536).toString("utf8")) ?? this.#longTurnEnd(line);
    const run = thread === null ? undefined : this.#threads.get(thread);
    if (run) run.endSeq = this.last;
  }

  read(after: number, journal: boolean): { output: RunnerOutput[]; more: boolean } {
    if (!journal) this.#see(after);
    const output: RunnerOutput[] = [];
    let bytes = 0;
    for (let index = this.#firstAfter(after); index < this.#entries.length; index += 1) {
      const entry = this.#entries[index];
      if (!entry || (!journal && entry.stream === "stdin")) continue;
      if (output.length >= RUNNER_LIMITS.readChunks) return { output, more: true };
      if (output.length > 0 && bytes + entry.length > RUNNER_LIMITS.readBytes) return { output, more: true };
      const data = Buffer.alloc(entry.length);
      readSync(entry.segment.file, data, 0, entry.length, entry.offset);
      output.push({ seq: entry.seq, stream: entry.stream, data: data.toString("base64") });
      bytes += entry.length;
      if (!journal) this.#sent = Math.max(this.#sent, entry.seq);
    }
    return { output, more: false };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const segment of this.#segments) closeSync(segment.file);
    this.#segments = [];
    this.#entries = [];
    rmSync(this.#folder, { recursive: true, force: true });
  }

  #longTurnEnd(line: Buffer): string | null {
    return line.length > 65_536 && line.subarray(0, 400).includes('"turn/completed"')
      ? turnEnd(this.#provider, line.toString("utf8"))
      : null;
  }

  #startTurn(thread: string, message: string | null): void {
    this.#prologueEnd ??= this.last;
    const run = this.#threads.get(thread);
    if (run?.endSeq === null) {
      if (message !== null) run.messages.add(message);
      return;
    }
    this.#threads.set(thread, {
      messages: new Set(message === null ? [] : [message]),
      startSeq: this.#nextSeq,
      endSeq: null,
    });
    this.#forgetOldTurns();
  }

  #forgetOldTurns(): void {
    for (const [thread, run] of this.#threads)
      if (run.endSeq !== null && run.endSeq <= this.#seen) this.#threads.delete(thread);
    const kept = Math.min(...[...this.#threads.values()].map((run) => run.startSeq), this.#seen + 1);
    const prologueEnd = this.#prologueEnd ?? 0;
    this.#entries = this.#entries.filter((entry) => entry.seq <= prologueEnd || entry.seq >= kept);
    const used = new Set(this.#entries.map((entry) => entry.segment));
    this.#segments = this.#segments.filter((segment) => {
      if (used.has(segment)) return true;
      closeSync(segment.file);
      rmSync(segment.path, { force: true });
      return false;
    });
    this.#addSegment();
  }

  #addSegment(): Segment {
    const path = join(this.#folder, `${this.#nextSeq}.log`);
    const segment = { path, file: openSync(path, "w+", 0o600), bytes: 0, lastSeq: 0 };
    this.#segments.push(segment);
    return segment;
  }

  #append(stream: RunnerStream, line: Buffer): void {
    if (this.#closed) return;
    const segment = this.#segments.at(-1) ?? this.#addSegment();
    for (let start = 0; start < line.length; start += RUNNER_LIMITS.chunkBytes) {
      const part = line.subarray(start, start + RUNNER_LIMITS.chunkBytes);
      for (let written = 0; written < part.length; )
        written += writeSync(segment.file, part, written, part.length - written, segment.bytes + written);
      this.#entries.push({ seq: this.#nextSeq, stream, segment, offset: segment.bytes, length: part.length });
      segment.bytes += part.length;
      segment.lastSeq = this.#nextSeq;
      this.#nextSeq += 1;
      if (stream !== "stdin") this.#unseenBytes += part.length;
    }
  }

  #see(after: number): void {
    if (after <= this.#seen) return;
    for (let index = this.#firstAfter(this.#seen); index < this.#entries.length; index += 1) {
      const entry = this.#entries[index];
      if (!entry || entry.seq > after) break;
      if (entry.stream !== "stdin") this.#unseenBytes -= entry.length;
    }
    this.#seen = Math.min(after, this.last);
  }

  #firstAfter(seq: number): number {
    let low = 0;
    let high = this.#entries.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if ((this.#entries[middle]?.seq ?? 0) <= seq) low = middle + 1;
      else high = middle;
    }
    return low;
  }
}
