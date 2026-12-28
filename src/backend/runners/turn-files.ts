import { Effect, Fiber } from "effect";

const LIVE_SYNC_MS = 10_000;
const LIVE_SYNC_REST_FACTOR = 10;
const TOOL_CALL = /"method":"item\/tool\/call"|"subtype":"mcp_message"/u;
const FILE_ARGUMENT = /"(?:path|paths|file|files|filePath|folder|directory|image|images|attachments)":/u;

function startsTurn(line: string): boolean {
  return line.includes('"method":"turn/start"') || line.startsWith('{"type":"user"');
}

function endsTurn(line: string): boolean {
  return line.includes('"method":"turn/completed"') || line.startsWith('{"type":"result"');
}

export class TurnFiles {
  readonly #root: string;
  readonly #sync: (repositories: boolean) => Effect.Effect<void>;
  #live: Fiber.Fiber<void> | null = null;

  constructor(root: string, sync: (repositories: boolean) => Effect.Effect<void>) {
    this.#root = root;
    this.#sync = sync;
  }

  beforeInput(line: string): Effect.Effect<void> {
    if (!startsTurn(line)) return Effect.void;
    return this.#sync(true).pipe(Effect.andThen(Effect.sync(() => this.#startLive())));
  }

  joined(): Effect.Effect<void> {
    return this.#sync(false).pipe(Effect.andThen(Effect.sync(() => this.#startLive())));
  }

  beforeOutput(line: string): Effect.Effect<void> {
    if (endsTurn(line)) {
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

  #startLive(): void {
    if (this.#live) return;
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
