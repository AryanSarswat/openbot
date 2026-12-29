import { randomBytes, timingSafeEqual } from "node:crypto";
import { connect, createServer } from "node:net";
import { isDynamicRecord, isString } from "@openbot/contracts/runtime-values";
import { sourceText } from "@openbot/i18n/source";
import { createOpenBotLogger, toLogValue } from "@openbot/logging";
import { Deferred, Effect, Fiber, Schema } from "effect";
import { type RunnerFailure, runnerIO } from "../../backend/runners/runner-failure";
import { doorHelloProof, doorRequestProof, RUNNER_HELLO_PATH, RUNNER_HOME_HEADER, runnerDoorKey } from "../runner-door";
import { endSsh, type SshLaunch, type SshTarget, sshAddress, sshArguments, sshFailed, sshProblem } from "./ssh-command";

const logger = createOpenBotLogger("runner-ssh");

const READY_LIMIT_MS = 20_000;
const FORWARD_LIMIT_MS = 60_000;
const READY_POLL_MS = 150;
const HELLO_TIMEOUT_MS = 5_000;
const HEARTBEAT_MS = 10_000;
const LOST_HEARTBEATS = 2;
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 60_000;
const STABLE_MS = 30_000;
const HOLD_COMMAND = "cat || findstr x";
const ERRORS_KEPT = 16_000;

export interface SshDoor {
  readonly port: number;
  readonly token: string;
}

export interface SshTunnelOptions {
  readonly target: SshTarget;
  readonly homeId: string;
  readonly launch: SshLaunch;
  readonly door: () => SshDoor;
  readonly doorRefused: () => Effect.Effect<boolean>;
  readonly changed: () => void;
  readonly readyLimitMs?: number;
}

export class SshRequestFailed extends Schema.TaggedError<SshRequestFailed>()("SshRequestFailed", {
  message: Schema.String,
  status: Schema.NullOr(Schema.Number),
}) {}

function requestFailed(message: string, status: number | null): SshRequestFailed {
  return new SshRequestFailed({ message, status });
}

type Hello = { readonly state: "ready"; readonly challenge: string } | { readonly state: "refused" | "silent" };

function reservePort(): Effect.Effect<number, RunnerFailure> {
  return runnerIO(
    () =>
      new Promise<number>((resolve, reject) => {
        const server = createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          server.close(() =>
            address && typeof address !== "string" ? resolve(address.port) : reject(new Error("No free port.")),
          );
        });
      }),
  );
}

function lostPort(errors: string, port: number): boolean {
  return new RegExp(`(?:\\]:|port:? )${port}\\b`, "u").test(errors);
}

function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" });
    const answer = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.once("connect", () => answer(true));
    socket.once("error", () => answer(false));
  });
}

async function sayHello(port: number, homeId: string, door: SshDoor): Promise<Hello> {
  const nonce = randomBytes(16).toString("hex");
  try {
    const response = await fetch(`http://127.0.0.1:${port}${RUNNER_HELLO_PATH}?home=${homeId}&nonce=${nonce}`, {
      signal: AbortSignal.timeout(HELLO_TIMEOUT_MS),
      redirect: "error",
    });
    const answer = await response.json().catch(() => null);
    const proofs = isDynamicRecord(answer) && Array.isArray(answer.proofs) ? answer.proofs.filter(isString) : [];
    const challenge = isDynamicRecord(answer) && isString(answer.challenge) ? answer.challenge : "";
    const expected = Buffer.from(doorHelloProof(runnerDoorKey(door.token), { port: door.port, challenge }, nonce));
    const known = proofs.map((proof) => Buffer.from(proof));
    return known.some((proof) => proof.length === expected.length && timingSafeEqual(proof, expected))
      ? { state: "ready", challenge }
      : { state: "refused" };
  } catch {
    return { state: "silent" };
  }
}

export class SshTunnel {
  readonly target: SshTarget;
  readonly #options: SshTunnelOptions;
  #running: Fiber.Fiber<void> | null = null;
  #open: {
    readonly port: number;
    readonly door: SshDoor;
    readonly challenge: string;
    readonly lost: AbortController;
  } | null = null;
  #problem: string | null = null;
  #renewed = false;
  #wake = Deferred.makeUnsafe<void>();

  constructor(options: SshTunnelOptions) {
    this.#options = options;
    this.target = options.target;
  }

  get up(): boolean {
    return this.#open !== null;
  }

  get problem(): string | null {
    return this.#open === null ? this.#problem : null;
  }

  start(): void {
    this.#running ??= Effect.runFork(this.#keepOpen());
  }

  stop(): Effect.Effect<void> {
    const running = this.#running;
    this.#running = null;
    return running ? Fiber.interrupt(running).pipe(Effect.asVoid) : Effect.void;
  }

  wake(): void {
    const waiting = this.#wake;
    this.#wake = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(waiting, Effect.void);
  }

  request(path: string, body: string, timeoutMs: number): Effect.Effect<unknown, SshRequestFailed> {
    return Effect.tryPromise({
      try: async (signal) => {
        const open = this.#open;
        if (!open) throw this.#noAnswer();
        const response = await fetch(`http://127.0.0.1:${open.port}${path}`, {
          method: "POST",
          body,
          redirect: "error",
          headers: {
            "content-type": "application/json",
            authorization: doorRequestProof(
              runnerDoorKey(open.door.token),
              { port: open.door.port, challenge: open.challenge },
              path,
            ),
            [RUNNER_HOME_HEADER]: this.#options.homeId,
          },
          signal: AbortSignal.any([signal, open.lost.signal, AbortSignal.timeout(timeoutMs)]),
        });
        const answer = await response.json();
        if (response.ok) return answer;
        const message = isDynamicRecord(answer) && isString(answer.error) ? answer.error : `HTTP ${response.status}`;
        if (response.status === 401) this.wake();
        throw requestFailed(message, response.status);
      },
      catch: (cause) => {
        if (cause instanceof SshRequestFailed) return cause;
        logger.info("A request over SSH to a runner did not get an answer.", { error: toLogValue(cause) });
        return this.#noAnswer();
      },
    });
  }

  #noAnswer(): SshRequestFailed {
    return requestFailed(sourceText("error.runner.sshNoAnswer", { address: sshAddress(this.target) }), null);
  }

  readonly #keepOpen = Effect.fn("SshTunnel.keepOpen")(function* (this: SshTunnel) {
    for (let wait = RETRY_FIRST_MS; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
      const startedAt = Date.now();
      const renewedBefore = this.#renewed;
      this.#renewed = false;
      yield* this.#once().pipe(
        Effect.catch((failure) => Effect.sync(() => this.#failed(failure))),
        Effect.scoped,
      );
      if (Date.now() - startedAt >= STABLE_MS || (this.#renewed && !renewedBefore)) wait = RETRY_FIRST_MS;
      yield* Effect.raceFirst(Effect.sleep(wait), this.#woken());
    }
  });

  #woken(): Effect.Effect<void> {
    return Effect.suspend(() => Deferred.await(this.#wake));
  }

  #failed({ cause }: RunnerFailure): void {
    const problem = cause instanceof Error ? cause.message : String(cause);
    if (problem === this.#problem) return;
    this.#problem = problem;
    logger.warn("An SSH connection to a runner did not open.", { problem });
    this.#options.changed();
  }

  readonly #once = Effect.fn("SshTunnel.once")(function* (this: SshTunnel) {
    const { target, launch, homeId } = this.#options;
    const door = this.#options.door();
    const port = yield* reservePort();
    let errors = "";
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        launch(sshArguments(target, [`LocalForward=127.0.0.1:${port} 127.0.0.1:${door.port}`], [HOLD_COMMAND])),
      ),
      (started) => Effect.sync(() => endSsh(started)),
    );
    child.stdout?.resume();
    child.stdin?.on("error", () => undefined);
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      errors = (errors + chunk).slice(-ERRORS_KEPT);
    });
    const ended = Effect.callback<never, RunnerFailure>((resume) => {
      const done = () => resume(sshFailed(sshProblem(target, errors)));
      const missing = () => resume(sshFailed(sourceText("error.runner.sshMissing")));
      child.once("error", missing);
      child.once("close", done);
      if (child.exitCode !== null || child.signalCode !== null) done();
      return Effect.sync(() => {
        child.off("error", missing);
        child.off("close", done);
      });
    });
    const serve = Effect.gen({ self: this }, function* () {
      const hello = Effect.promise(() => sayHello(port, homeId, door));
      const forwardBy = Date.now() + FORWARD_LIMIT_MS;
      while (!(yield* Effect.promise(() => accepts(port))) && Date.now() < forwardBy) {
        if (lostPort(errors, port)) return yield* sshFailed(sshProblem(target, errors));
        yield* Effect.sleep(READY_POLL_MS);
      }
      const readyBy = Date.now() + (this.#options.readyLimitMs ?? READY_LIMIT_MS);
      let answer = yield* hello;
      while (answer.state === "silent" && Date.now() < readyBy) {
        yield* Effect.sleep(READY_POLL_MS);
        answer = yield* hello;
      }
      if (answer.state !== "ready") {
        this.#renewed = yield* this.#options.doorRefused();
        return yield* sshFailed(sourceText("error.runner.sshNoAnswer", { address: sshAddress(target) }));
      }
      const { challenge } = answer;
      const lost = new AbortController();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          this.#open = { port, door, challenge, lost };
          this.#problem = null;
          logger.info("Opened an SSH connection to a runner.");
          this.#options.changed();
        }),
        () =>
          Effect.sync(() => {
            this.#open = null;
            lost.abort(new Error("The SSH connection closed."));
            this.#options.changed();
          }),
      );
      for (let missed = 0; missed < LOST_HEARTBEATS; ) {
        if (missed === 0) yield* Effect.raceFirst(Effect.sleep(HEARTBEAT_MS), this.#woken());
        const beat = yield* hello;
        if (beat.state === "refused") {
          this.#renewed = yield* this.#options.doorRefused();
          break;
        }
        if (beat.state === "ready") this.#open = { port, door, challenge: beat.challenge, lost };
        missed = beat.state === "ready" ? 0 : missed + 1;
      }
      logger.info("An SSH connection to a runner stopped answering. OpenBot opens it again.");
    });
    yield* Effect.raceFirst(serve, ended);
  });
}
