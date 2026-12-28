import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { RUNNER_CODECS, type RunnerDoorAnswer } from "@openbot/contracts/team-protocol/runner-v1";
import { sourceText } from "@openbot/i18n/source";
import { createOpenBotLogger, toLogValue } from "@openbot/logging";
import { runCauseEffect } from "../backend/effect-boundary";
import type { RunnerHost } from "../backend/runners/runner-process-host";
import type { RunnerStore } from "../backend/runners/runner-store";
import { listenLoopback } from "./listen-loopback";
import { HttpError } from "./team-api/http-error";
import { type RunnerDoors, routeRunner } from "./team-api/route-runner";

const logger = createOpenBotLogger("runner-door");
const NONCE = /^[a-f0-9]{32}$/u;

export const RUNNER_HELLO_PATH = "/hello";
export const RUNNER_HOME_HEADER = "x-openbot-home";

export function runnerDoorKey(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function runnerDoorProof(key: string, nonce: string): string {
  return createHmac("sha256", key).update(nonce).digest("hex");
}

interface RunnerDoorOptions {
  readonly host: RunnerHost;
  readonly store: RunnerStore;
  readonly ownerId: () => string | null;
}

export class RunnerDoor implements RunnerDoors {
  readonly #options: RunnerDoorOptions;
  #server: Server | null = null;
  #port: Promise<number> | null = null;

  constructor(options: RunnerDoorOptions) {
    this.#options = options;
  }

  async restore(): Promise<void> {
    if (this.#options.store.hasDoors) await this.#listen();
  }

  async open(homeId: string): Promise<RunnerDoorAnswer> {
    const ownerId = this.#options.ownerId();
    if (ownerId === null) throw new HttpError(403, sourceText("error.runner.ownerOnly"));
    const port = await this.#listen();
    const token = randomBytes(32).toString("hex");
    await runCauseEffect(this.#options.store.setDoor(homeId, { key: runnerDoorKey(token), ownerId }));
    return { port, token };
  }

  close(): void {
    this.#server?.close();
    this.#server?.closeAllConnections();
    this.#server = null;
    this.#port = null;
  }

  #listen(): Promise<number> {
    this.#port ??= this.#start().catch((error: unknown) => {
      this.#port = null;
      throw error;
    });
    return this.#port;
  }

  async #start(): Promise<number> {
    const { store } = this.#options;
    const server = createServer((request, response) => void this.#handle(request, response));
    const port = await listenLoopback(
      server,
      () => new Error(sourceText("error.team.bindFailed")),
      store.doorPort ?? undefined,
    );
    this.#server = server;
    await runCauseEffect(store.setDoorPort(port));
    return port;
  }

  #keyOf(homeId: string | null): string | null {
    const door = homeId === null ? null : this.#options.store.door(homeId);
    return door !== null && door.ownerId === this.#options.ownerId() ? door.key : null;
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = URL.parse(request.url ?? "/", "http://127.0.0.1");
    const json = (status: number, value: unknown) => {
      if (!response.headersSent && !response.destroyed) {
        response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify(value));
      }
      return "handled" as const;
    };
    try {
      if (!url) throw new HttpError(400, sourceText("error.team.requestFailed"));
      if (request.method === "GET" && url.pathname === RUNNER_HELLO_PATH) {
        const key = this.#keyOf(url.searchParams.get("home"));
        const nonce = url.searchParams.get("nonce") ?? "";
        if (key === null || !NONCE.test(nonce)) throw new HttpError(401, sourceText("error.runner.ownerOnly"));
        json(200, { proof: runnerDoorProof(key, nonce) });
        return;
      }
      const homeId = request.headers[RUNNER_HOME_HEADER];
      const key = this.#keyOf(typeof homeId === "string" ? homeId : null);
      const token = request.headers.authorization?.replace(/^Bearer /u, "") ?? "";
      if (key === null || !timingSafeEqual(Buffer.from(key), Buffer.from(runnerDoorKey(token))))
        throw new HttpError(401, sourceText("error.runner.ownerOnly"));
      const outcome = await routeRunner(
        {
          request,
          response,
          url,
          method: request.method ?? "",
          member: { role: "owner" },
          json: (status, value) => json(status, RUNNER_CODECS.get(url.pathname)?.response(status, value) ?? value),
        },
        this.#options.host,
        this,
      );
      if (outcome !== "handled") throw new HttpError(404, sourceText("error.team.requestFailed"));
    } catch (error) {
      if (!(error instanceof HttpError)) logger.warn("A runner request failed.", { error: toLogValue(error) });
      const status = error instanceof HttpError ? error.status : 500;
      json(status, { error: error instanceof HttpError ? error.message : sourceText("error.team.requestFailed") });
    }
  }
}
