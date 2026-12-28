import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type DynamicRecord, isDynamicRecord, isString } from "@openbot/contracts/runtime-values";
import { RUNNER_LIMITS, type RunnerFileEntry } from "@openbot/contracts/team-protocol/runner-v1";
import { createOpenBotLogger } from "@openbot/logging";
import { Effect, Semaphore } from "effect";
import { writeJsonFileAtomically } from "../atomic-json-file";
import { readVersionedJsonFile, type VersionedJsonFormat } from "../versioned-json-store";
import { type RunnerFailure, runnerIO, toRunnerFailure } from "./runner-failure";
import type { SyncFolder, SyncSide } from "./sync-folder";
import { conflictPath, planSync, type SyncStep } from "./sync-plan";

const logger = createOpenBotLogger("runner-sync");

const COPIES_AT_ONCE = 4;
export const RECOVERY_DAYS = 30;

const BASE_FORMAT: VersionedJsonFormat<Map<string, string>> = { current: 1, releases: { 1: decodeBase } };

function decodeBase(file: DynamicRecord): Map<string, string> {
  if (!isDynamicRecord(file.files)) throw new Error("Invalid sync record.");
  return new Map(
    Object.entries(file.files).map(([path, hash]) => {
      if (!isString(hash)) throw new Error("Invalid sync record.");
      return [path, hash];
    }),
  );
}

export interface SyncResult {
  readonly sent: number;
  readonly received: number;
  readonly removed: number;
  readonly conflicts: readonly string[];
  readonly skipped: readonly string[];
  readonly unfinished: number;
}

export interface SyncProgress {
  readonly done: number;
  readonly total: number;
}

interface FolderSyncOptions {
  readonly home: SyncFolder;
  readonly recordsDirectory: string;
}

interface FolderSyncRequest {
  readonly runner: { readonly id: string; readonly name: string; readonly side: SyncSide };
  readonly folder: string;
  readonly repositories: boolean;
  readonly progress?: (progress: SyncProgress) => void;
}

const copyFileBetween = Effect.fn("FolderSync.copyFile")(function* (
  from: SyncSide,
  to: SyncSide,
  file: RunnerFileEntry,
  target: string,
  over: string | null,
) {
  const uploadId = randomUUID();
  for (let offset = 0; ; ) {
    const piece = yield* from.read(file.path, offset);
    const finish = piece.end ? { hash: file.hash, executable: file.executable, expected: over } : null;
    const applied = yield* to.write(target, uploadId, offset, piece.data, finish);
    if (finish) return applied;
    offset += piece.data.length;
    if (offset > RUNNER_LIMITS.fileBytes) return false;
  }
});

export class FolderSync {
  readonly #home: SyncFolder;
  readonly #recordsDirectory: string;
  readonly #locks = new Map<string, Semaphore.Semaphore>();

  constructor(options: FolderSyncOptions) {
    this.#home = options.home;
    this.#recordsDirectory = options.recordsDirectory;
  }

  sync(request: FolderSyncRequest): Effect.Effect<SyncResult, RunnerFailure> {
    const key = `${request.runner.id}\n${request.folder}`;
    const lock = this.#locks.get(key) ?? Semaphore.makeUnsafe(1);
    this.#locks.set(key, lock);
    return lock.withPermit(this.#sync(request));
  }

  send(
    from: SyncSide,
    to: SyncSide,
    file: RunnerFileEntry,
    over: string | null,
  ): Effect.Effect<boolean, RunnerFailure> {
    return copyFileBetween(from, to, file, file.path, over);
  }

  readonly #sync = Effect.fn("FolderSync.sync")(function* (this: FolderSync, request: FolderSyncRequest) {
    const { runner, folder } = request;
    const record = this.#recordPath(runner.id, folder);
    const loaded = yield* readVersionedJsonFile(record, BASE_FORMAT);
    const base = loaded.value ?? new Map<string, string>();
    const [home, remote] = yield* Effect.all([this.#home.list(folder), runner.side.list(folder)], {
      concurrency: "unbounded",
    });
    const plan = planSync({ home, runner: remote, base, repositories: request.repositories });
    const next = new Map(base);
    for (const [path, hash] of plan.same) next.set(path, hash);
    for (const path of plan.forgotten) next.delete(path);
    const conflicts: string[] = [];
    const counts = { sent: 0, received: 0, removed: 0, unfinished: 0, done: 0 };
    const taken = new Set([...home.files, ...remote.files].map((file) => file.path));
    const ordered = plan.steps.filter((step) => inRepository(step));
    const free = plan.steps.filter((step) => !inRepository(step));
    const run = (step: SyncStep) =>
      this.#apply(step, runner, next, conflicts, taken, counts).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            counts.done += 1;
            request.progress?.({ done: counts.done, total: plan.steps.length });
          }),
        ),
      );
    const copied = yield* Effect.exit(
      Effect.forEach(free, run, { concurrency: COPIES_AT_ONCE, discard: true }).pipe(
        Effect.andThen(Effect.forEach(ordered, run, { discard: true })),
      ),
    );
    if (!sameRecord(base, next)) yield* this.#save(loaded.writePath, next);
    yield* copied;
    if (plan.steps.length > 0)
      logger.info("Synchronized a folder with a runner.", {
        sent: counts.sent,
        received: counts.received,
        removed: counts.removed,
        conflicts: conflicts.length,
        unfinished: counts.unfinished,
      });
    return {
      sent: counts.sent,
      received: counts.received,
      removed: counts.removed,
      unfinished: counts.unfinished,
      conflicts,
      skipped: [...new Set([...home.skipped, ...remote.skipped])],
    } satisfies SyncResult;
  });

  readonly #apply = Effect.fn("FolderSync.apply")(function* (
    this: FolderSync,
    step: SyncStep,
    runner: FolderSyncRequest["runner"],
    record: Map<string, string>,
    conflicts: string[],
    taken: Set<string>,
    counts: { sent: number; received: number; removed: number; unfinished: number },
  ) {
    const note = (applied: boolean, path: string, hash: string | null, count: "sent" | "received" | "removed") => {
      if (!applied) {
        counts.unfinished += 1;
        return;
      }
      counts[count] += 1;
      if (hash === null) record.delete(path);
      else record.set(path, hash);
    };
    switch (step.kind) {
      case "copy": {
        const [from, to] = step.to === "runner" ? [this.#home, runner.side] : [runner.side, this.#home];
        const applied = yield* copyFileBetween(from, to, step.file, step.file.path, step.over);
        note(applied, step.file.path, step.file.hash, step.to === "runner" ? "sent" : "received");
        return;
      }
      case "remove": {
        const side = step.at === "runner" ? runner.side : this.#home;
        note(yield* side.remove(step.path, step.hash), step.path, null, "removed");
        return;
      }
      case "conflict": {
        const path = conflictPath(step.runner.path, runner.name, (candidate) => taken.has(candidate));
        taken.add(path);
        const kept = yield* copyFileBetween(runner.side, this.#home, step.runner, path, null);
        if (!kept) {
          counts.unfinished += 1;
          return;
        }
        conflicts.push(path);
        const sent = yield* copyFileBetween(this.#home, runner.side, step.home, step.home.path, step.runner.hash);
        note(sent, step.home.path, step.home.hash, "sent");
        return;
      }
      case "keep-home": {
        const { home, runner: other } = step;
        const cleared = other ? yield* runner.side.remove(other.path, other.hash) : true;
        if (!home || !cleared) note(cleared, other?.path ?? "", null, "removed");
        else note(yield* copyFileBetween(this.#home, runner.side, home, home.path, null), home.path, home.hash, "sent");
        if (other?.path.endsWith("/.git/HEAD")) conflicts.push(other.path.slice(0, -"/HEAD".length));
        return;
      }
    }
  });

  #recordPath(runnerId: string, folder: string): string {
    const name = createHash("sha256").update(`${runnerId}\n${folder}`).digest("hex");
    return join(this.#recordsDirectory, `${name}.json`);
  }

  #save(path: string, record: ReadonlyMap<string, string>): Effect.Effect<void, RunnerFailure> {
    return runnerIO(() => mkdir(dirname(path), { recursive: true, mode: 0o700 })).pipe(
      Effect.andThen(
        writeJsonFileAtomically(path, { version: 1, files: Object.fromEntries(record) }).pipe(toRunnerFailure),
      ),
      Effect.asVoid,
    );
  }
}

function inRepository(step: SyncStep): boolean {
  const path =
    step.kind === "copy"
      ? step.file.path
      : step.kind === "remove"
        ? step.path
        : step.kind === "conflict"
          ? step.home.path
          : (step.home?.path ?? step.runner?.path ?? "");
  return path.split("/").includes(".git");
}

function sameRecord(left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>): boolean {
  return left.size === right.size && [...left].every(([path, hash]) => right.get(path) === hash);
}

export const clearOldRecovery = Effect.fn("FolderSync.clearOldRecovery")(function* (directory: string, now: number) {
  const days = yield* runnerIO(() => readdir(directory)).pipe(Effect.orElseSucceed(() => []));
  for (const day of days) {
    const at = /^\d{4}-\d{2}-\d{2}$/u.test(day) ? Date.parse(day) : Number.NaN;
    if (now - at > RECOVERY_DAYS * 24 * 60 * 60_000)
      yield* runnerIO(() => rm(join(directory, day), { recursive: true, force: true })).pipe(Effect.ignore);
  }
});
