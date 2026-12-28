import type { RunnerProviderId } from "@openbot/contracts/team-protocol/runner-v1";
import { Effect, Fiber } from "effect";
import { turnEnd, turnStart } from "./run-protocol";

const LIVE_SYNC_MS = 10_000;
const LIVE_SYNC_REST_FACTOR = 10;
const TOOL_CALL = /"method":"item\/tool\/call"|"subtype":"mcp_message"/u;
const FILE_ARGUMENT = /"(?:path|paths|file|files|filePath|folder|directory|image|images|attachments)":/u;

export interface SyncedRepositories {
  readonly workspace: boolean;
  readonly shared: boolean;
}

export const NO_REPOSITORIES: SyncedRepositories = { workspace: false, shared: false };

export class OpenTurns {
  readonly #working = new Map<object, string>();
  readonly #unknownWork: () => boolean;

  constructor(unknownWork: () => boolean) {
    this.#unknownWork = unknownWork;
  }

  add(source: object, agentId: string): void {
    this.#working.set(source, agentId);
  }

  remove(source: object): void {
    this.#working.delete(source);
  }

  idle(agentId: string): SyncedRepositories {
    if (this.#unknownWork()) return NO_REPOSITORIES;
    return {
      workspace: ![...this.#working.values()].includes(agentId),
      shared: this.#working.size === 0,
    };
  }
}

interface TurnFilesOptions {
  readonly provider: RunnerProviderId;
  readonly root: string;
  readonly turns: OpenTurns;
  readonly agentId: string;
  readonly sync: (repositories: SyncedRepositories) => Effect.Effect<void>;
}

export class TurnFiles {
  readonly #provider: RunnerProviderId;
  readonly #root: string;
  readonly #turns: OpenTurns;
  readonly #agentId: string;
  readonly #sync: (repositories: SyncedRepositories) => Effect.Effect<void>;
  readonly #open = new Set<string>();
  #live: Fiber.Fiber<void> | null = null;

  constructor(options: TurnFilesOptions) {
    this.#provider = options.provider;
    this.#root = options.root;
    this.#turns = options.turns;
    this.#agentId = options.agentId;
    this.#sync = options.sync;
  }

  beforeInput(line: string): Effect.Effect<void> {
    const start = turnStart(this.#provider, line);
    return start ? this.#begin(start.thread, true) : Effect.void;
  }

  joined(line: string): Effect.Effect<void> {
    const start = turnStart(this.#provider, line);
    return start ? this.#begin(start.thread, false) : Effect.void;
  }

  beforeOutput(line: string): Effect.Effect<void> {
    const ended = turnEnd(this.#provider, line);
    if (ended !== null) {
      this.#open.delete(ended);
      if (this.#open.size === 0) this.stop();
      return this.#sync(this.#turns.idle(this.#agentId));
    }
    const usesFile = TOOL_CALL.test(line) && (FILE_ARGUMENT.test(line) || line.includes(this.#root));
    return usesFile ? this.#sync(NO_REPOSITORIES) : Effect.void;
  }

  stop(): void {
    const live = this.#live;
    this.#live = null;
    this.#open.clear();
    this.#turns.remove(this);
    if (live) Effect.runFork(Fiber.interrupt(live));
  }

  #begin(thread: string, mayCopy: boolean): Effect.Effect<void> {
    const idle = mayCopy ? this.#turns.idle(this.#agentId) : NO_REPOSITORIES;
    this.#open.add(thread);
    this.#turns.add(this, this.#agentId);
    return this.#sync(idle).pipe(Effect.andThen(Effect.sync(() => this.#startLive())));
  }

  #startLive(): void {
    if (this.#live || this.#open.size === 0) return;
    this.#live = Effect.runFork(
      Effect.gen({ self: this }, function* () {
        let rest = LIVE_SYNC_MS;
        for (;;) {
          yield* Effect.sleep(rest);
          const startedAt = Date.now();
          yield* this.#sync(NO_REPOSITORIES);
          rest = Math.max(LIVE_SYNC_MS, (Date.now() - startedAt) * LIVE_SYNC_REST_FACTOR);
        }
      }),
    );
  }
}
