import type { RunnerProviderId } from "@openbot/contracts/team-protocol/runner-v1";
import { Effect, Fiber } from "effect";
import { TurnTracker } from "./run-protocol";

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
  readonly #tracker: TurnTracker;
  readonly #root: string;
  readonly #turns: OpenTurns;
  readonly #agentId: string;
  readonly #sync: (repositories: SyncedRepositories) => Effect.Effect<void>;
  #live: Fiber.Fiber<void> | null = null;

  constructor(options: TurnFilesOptions) {
    this.#tracker = new TurnTracker(options.provider);
    this.#root = options.root;
    this.#turns = options.turns;
    this.#agentId = options.agentId;
    this.#sync = options.sync;
  }

  beforeInput(line: string): Effect.Effect<void> {
    const idle = this.#turns.idle(this.#agentId);
    return this.#tracker.input(line) ? this.#begin(idle) : Effect.void;
  }

  joined(line: string): Effect.Effect<void> {
    return this.#tracker.input(line) ? this.#begin(NO_REPOSITORIES) : Effect.void;
  }

  beforeOutput(line: string): Effect.Effect<void> {
    const change = this.#tracker.output(line);
    if (change?.kind === "opened") return this.#begin(NO_REPOSITORIES);
    if (change) {
      if (!this.#tracker.open) this.stop();
      return this.#sync(this.#turns.idle(this.#agentId));
    }
    const usesFile = TOOL_CALL.test(line) && (FILE_ARGUMENT.test(line) || line.includes(this.#root));
    return usesFile ? this.#sync(NO_REPOSITORIES) : Effect.void;
  }

  stop(): void {
    const live = this.#live;
    this.#live = null;
    this.#turns.remove(this);
    if (live) Effect.runFork(Fiber.interrupt(live));
  }

  #begin(repositories: SyncedRepositories): Effect.Effect<void> {
    this.#turns.add(this, this.#agentId);
    return this.#sync(repositories).pipe(Effect.andThen(Effect.sync(() => this.#startLive())));
  }

  #startLive(): void {
    if (this.#live || !this.#tracker.open) return;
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
