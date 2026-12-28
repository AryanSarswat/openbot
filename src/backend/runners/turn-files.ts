import type { RunnerProviderId } from "@openbot/contracts/team-protocol/runner-v1";
import { Effect, Fiber } from "effect";
import { turnEnd, turnStart } from "./run-protocol";

const LIVE_SYNC_MS = 10_000;
const LIVE_SYNC_REST_FACTOR = 10;
const TOOL_CALL = /"method":"item\/tool\/call"|"subtype":"mcp_message"/u;
const FILE_ARGUMENT = /"(?:path|paths|file|files|filePath|folder|directory|image|images|attachments)":/u;

export class TurnFiles {
  readonly #provider: RunnerProviderId;
  readonly #root: string;
  readonly #sync: (repositories: boolean) => Effect.Effect<void>;
  readonly #open = new Set<string>();
  #live: Fiber.Fiber<void> | null = null;

  constructor(provider: RunnerProviderId, root: string, sync: (repositories: boolean) => Effect.Effect<void>) {
    this.#provider = provider;
    this.#root = root;
    this.#sync = sync;
  }

  beforeInput(line: string): Effect.Effect<void> {
    const start = turnStart(this.#provider, line);
    return start ? this.#begin(start.thread, this.#open.size === 0) : Effect.void;
  }

  joined(line: string): Effect.Effect<void> {
    const start = turnStart(this.#provider, line);
    return start ? this.#begin(start.thread, false) : Effect.void;
  }

  beforeOutput(line: string): Effect.Effect<void> {
    const ended = turnEnd(this.#provider, line);
    if (ended !== null) {
      this.#open.delete(ended);
      if (this.#open.size > 0) return this.#sync(false);
      this.stop();
      return this.#sync(true);
    }
    const usesFile = TOOL_CALL.test(line) && (FILE_ARGUMENT.test(line) || line.includes(this.#root));
    return usesFile ? this.#sync(false) : Effect.void;
  }

  stop(): void {
    const live = this.#live;
    this.#live = null;
    if (live) Effect.runFork(Fiber.interrupt(live));
  }

  #begin(thread: string, repositories: boolean): Effect.Effect<void> {
    this.#open.add(thread);
    return this.#sync(repositories).pipe(Effect.andThen(Effect.sync(() => this.#startLive())));
  }

  #startLive(): void {
    if (this.#live || this.#open.size === 0) return;
    this.#live = Effect.runFork(
      Effect.gen({ self: this }, function* () {
        let rest = LIVE_SYNC_MS;
        for (;;) {
          yield* Effect.sleep(rest);
          const startedAt = Date.now();
          yield* this.#sync(false);
          rest = Math.max(LIVE_SYNC_MS, (Date.now() - startedAt) * LIVE_SYNC_REST_FACTOR);
        }
      }),
    );
  }
}
