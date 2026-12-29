import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { SHARED_GAME_DESCRIPTION } from "@openbot/contracts/artifact-links";
import {
  GAME_ENGINE_SCRIPT,
  HOSTED_GAME_ENGINE_FOLDER,
  SHARED_LINK_RENEW_MS,
  type StudioShareInput,
  type StudioShareProblem,
  type StudioShareResult,
  sharedAppLink,
  WEB_GAME_FILE,
} from "@openbot/contracts/game-studio";
import { HOSTED_SITE_UPLOAD_LIMITS } from "@openbot/contracts/hosted-sites";
import type { AgentSummary, HostedSiteSummary } from "@openbot/contracts/ipc";
import { LIVE_APP_FILE } from "@openbot/contracts/live-apps";
import { isDynamicRecord, isString } from "@openbot/contracts/runtime-values";
import type { StudioAnswer } from "@openbot/contracts/studio-apps";
import {
  STUDIO_EXPLORE_COVER_MAX_BYTES,
  STUDIO_EXPLORE_TITLE_LIMIT,
  type StudioExploreApp,
  type StudioExploreCategory,
  type StudioExploreCoverMimeType,
  type StudioExploreHostInput,
  type StudioExploreHostProblem,
  type StudioExploreHostResult,
  type StudioSharedSiteStatus,
} from "@openbot/contracts/studio-explore";
import { containsPostSecret, createOpenBotLogger, toLogValue } from "@openbot/logging";
import { Effect, Schema, Semaphore } from "effect";
import { gameProject } from "../backend/agent/game-build";
import { readFile } from "../backend/agent/game-source-files";
import type { StudioCopyResult, StudioShareHost } from "../backend/agent/studio-share";
import { causeHelpers } from "../backend/effect-boundary";
import { isMissingFileError } from "../backend/file-errors";
import type { DashboardPageSites } from "./dashboard-page-publisher";
import { gamePageSource, gamePageWithoutPack, htmlText } from "./game-page";
import { type GameSource, gameSources, sourceHash } from "./game-sources";
import type { SharedGame, SharedGameExplore, SharedGamesStore } from "./shared-games-store";
import {
  collectLiveAnswers,
  createLiveKeys,
  deleteLiveData,
  type LiveKeys,
  type LiveLink,
  liveConfig,
  livePage,
  readLiveData,
  resetLiveData,
  usesLiveFeatures,
} from "./studio-live-link";
import {
  fetchRemix,
  isGodotRemix,
  remixFile,
  remixSources,
  requireEmptyProject,
  STUDIO_REMIX_FILE,
  type StudioRemixFailure,
  writeRemix,
} from "./studio-remix";

export const SHARED_GAME_FOLDER = "shared-games";
const TITLE_LIMIT = 120;
const TIMER_MS = 30 * 60_000;
const KEPT_AFTER_END_MS = 7 * 86_400_000;
const COLLECTED_AT_ONCE = 4;
const LAST_COLLECT_TIMEOUT = "10 seconds";
const PAYLOAD_TOO_LARGE = 413;
const TEXT_FILE =
  /^\.(?:cfg|csv|css|gd|gdshader|gdshaderinc|godot|gltf|html|js|json|jsx|mjs|res|scn|svg|tres|ts|tscn|tsx|txt|xml)$/iu;
const EMBEDDED_FILE = /;base64,([A-Za-z0-9+/=]+)/gu;
const BASE64_TEXT = /^[A-Za-z0-9+/]+={0,2}$/u;
const GONE = new Set(["site_deleted", "site_expired"]);
const TOO_LARGE = new Set(["site_too_large", "file_too_large"]);
const NOT_FOUND_CODES = new Set(["not_found", "app_not_found"]);
const COVER_ERROR_CODES = new Set(["cover_invalid", "cover_too_large", "invalid_cover"]);
const DESCRIPTION_ERROR_CODES = new Set(["description_required", "description_invalid", "invalid_description"]);
const SECRET_ERROR_CODES = new Set(["secret", "contains_secret"]);
const CREDIT_ERROR_CODES = new Set(["insufficient_credits", "not_enough_credits", "credits_spend_not_enough"]);
const LIMIT_ERROR_CODES = new Set(["site_limit", "site_limit_max"]);
const logger = createOpenBotLogger("studio-game-sharing");

export interface StudioExplorePublishInput {
  siteId: string;
  title: string;
  description: string;
  category: StudioExploreCategory;
  allowsRemix: boolean;
  coverBase64?: string | undefined;
  coverMimeType?: StudioExploreCoverMimeType | undefined;
  coverAspectRatio?: number | undefined;
  keepCover?: boolean | undefined;
  showCreatorAvatar?: boolean | undefined;
}

export interface StudioExploreApi {
  publish(input: StudioExplorePublishInput): Effect.Effect<StudioExploreApp, unknown>;
  unpublish(appId: string): Effect.Effect<void, unknown>;
}

interface StudioGameSharingOptions {
  store: SharedGamesStore;
  agent: (agentId: string) => AgentSummary | undefined;
  sites: DashboardPageSites;
  folder: string;
  localSites: boolean;
  signedIn: () => boolean;
  saveAnswers: (agentId: string, answers: StudioAnswer[]) => Effect.Effect<void, { readonly cause: unknown }>;
  exploreApi?: StudioExploreApi | undefined;
}

class StudioShareFailure extends Schema.TaggedError<StudioShareFailure>()("StudioShareFailure", {
  cause: Schema.Defect(),
}) {}

const { io, rewrap } = causeHelpers(StudioShareFailure);

function failureCode(cause: unknown): string | undefined {
  return cause instanceof Error && "code" in cause && isString(cause.code) ? cause.code : undefined;
}

function isExpired(expiresAt: number, now = Date.now()): boolean {
  return expiresAt > 0 && expiresAt <= now;
}

function isPastGrace(expiresAt: number, now = Date.now()): boolean {
  return expiresAt > 0 && expiresAt + KEPT_AFTER_END_MS < now;
}

function isGone(cause: unknown, expiresAt: number): boolean {
  const code = failureCode(cause);
  return code === "site_not_found" ? isExpired(expiresAt) : code !== undefined && GONE.has(code);
}

function pageHoldsSecret(html: string): boolean {
  if (containsPostSecret(html)) return true;
  for (const [, data = ""] of html.matchAll(EMBEDDED_FILE)) {
    const bytes = Buffer.from(data, "base64");
    if (isUtf8(bytes) && containsPostSecret(bytes.toString("utf8"))) return true;
  }
  return false;
}

function holdsSecret(files: GameSource[]): boolean {
  return files.some(({ path, bytes }) => TEXT_FILE.test(extname(path)) && containsPostSecret(bytes.toString("utf8")));
}

function shareProblem(cause: unknown): StudioShareProblem {
  const code = failureCode(cause);
  if (code === "site_limit") return "limit";
  const refusedSize = cause instanceof Error && "status" in cause && cause.status === PAYLOAD_TOO_LARGE;
  return refusedSize || (code && TOO_LARGE.has(code)) ? "large" : "failed";
}

function exploreFailure(error: unknown): StudioShareFailure {
  const cause = isDynamicRecord(error) && !(error instanceof Error) && "cause" in error ? error.cause : error;
  return new StudioShareFailure({ cause });
}

function exploreProblem(cause: unknown): StudioExploreHostProblem {
  const code = failureCode(cause);
  const status = cause instanceof Error && "status" in cause && typeof cause.status === "number" ? cause.status : 0;
  if (status === 402 || (code && CREDIT_ERROR_CODES.has(code))) return "credits";
  if (code && LIMIT_ERROR_CODES.has(code)) return "limit";
  if (code && COVER_ERROR_CODES.has(code)) return "cover";
  if (code && DESCRIPTION_ERROR_CODES.has(code)) return "description";
  if (code && SECRET_ERROR_CODES.has(code)) return "secret";
  return shareProblem(cause);
}

function isNotFound(cause: unknown): boolean {
  const status = cause instanceof Error && "status" in cause && typeof cause.status === "number" ? cause.status : null;
  const code = failureCode(cause);
  return status === 404 || (code !== undefined && NOT_FOUND_CODES.has(code));
}

function detectCoverMimeType(bytes: Uint8Array): StudioExploreCoverMimeType | null {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
    return "image/png";
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return "image/webp";
  return null;
}

function validateExploreCover(
  base64: string,
  mimeType: StudioExploreCoverMimeType | undefined,
): { base64: string; mimeType: StudioExploreCoverMimeType } | null {
  const normalized = base64.trim();
  if (!normalized || normalized.length % 4 !== 0 || !BASE64_TEXT.test(normalized)) return null;
  const bytes = Buffer.from(normalized, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > STUDIO_EXPLORE_COVER_MAX_BYTES) return null;
  const detected = detectCoverMimeType(bytes);
  if (!detected || (mimeType !== undefined && mimeType !== detected)) return null;
  return { base64: normalized, mimeType: detected };
}

function liveUsageOf(
  game: SharedGame,
  listed: readonly HostedSiteSummary[],
): { liveCreditCap: number; liveCreditsUsed?: number } {
  const saved = game.liveCreditCap ?? 0;
  const site = game.live ? listed.find((candidate) => candidate.id === game.siteId) : undefined;
  if (!site) return { liveCreditCap: saved };
  return { liveCreditCap: site.liveCreditCap ?? saved, liveCreditsUsed: site.liveCreditsUsed ?? 0 };
}

function hostedPage(html: string, title: string): string {
  if (!gamePageSource(html)) return html;
  const name = htmlText(title);
  return html
    .replace(GAME_ENGINE_SCRIPT, `${HOSTED_GAME_ENGINE_FOLDER}boot.js`)
    .replace(
      "<head>",
      () => `<head><title>${name}</title><meta name="viewport" content="width=device-width,initial-scale=1">`,
    );
}

function contentHash(html: string): string {
  return createHash("sha256").update(html).digest("hex");
}

export class StudioGameSharing implements StudioShareHost {
  readonly #options: StudioGameSharingOptions;
  readonly #queue = Semaphore.makeUnsafe(1);
  readonly #collecting = new Map<string, Semaphore.Semaphore>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #running = false;

  constructor(options: StudioGameSharingOptions) {
    this.#options = options;
  }

  start(): void {
    this.#running = true;
    this.resumeDeletes();
    const run = () => Effect.runFork(this.#collectAll().pipe(Effect.andThen(() => this.clearOldEndDates())));
    this.#timer = setInterval(run, TIMER_MS);
    this.#timer.unref();
    run();
  }

  stop(): Effect.Effect<void> {
    this.#running = false;
    clearInterval(this.#timer);
    return this.#queue.withPermit(
      Effect.suspend(() =>
        Effect.forEach([...this.#collecting.values()], (collecting) => collecting.withPermit(Effect.void), {
          discard: true,
        }),
      ),
    );
  }

  collectAnswers(agentId: string): Effect.Effect<boolean> {
    if (!this.#link(agentId)) return Effect.succeed(true);
    const collecting = this.#collecting.get(agentId) ?? Semaphore.makeUnsafe(1);
    this.#collecting.set(agentId, collecting);
    return collecting.withPermit(
      Effect.suspend(() => {
        const link = this.#link(agentId);
        if (!link) return Effect.succeed(true);
        return collectLiveAnswers(link, (answers) => this.#options.saveAnswers(agentId, answers)).pipe(
          Effect.as(true),
          Effect.catch(({ cause }) =>
            Effect.sync(() => {
              logger.warn("Could not collect the answers of a shared app.", { cause: toLogValue(cause) });
              return false;
            }),
          ),
        );
      }),
    );
  }

  siteDeleted(siteId: string): Effect.Effect<void, StudioShareFailure> {
    return Effect.suspend(() => {
      const { store } = this.#options;
      const [agentId, game] = store.findSite(siteId) ?? [];
      if (!agentId || !game?.live) return store.forgetSite(siteId).pipe(rewrap);
      if (game.stopped) return Effect.void;
      return store.set(agentId, { ...game, stopped: true }).pipe(
        rewrap,
        Effect.andThen(() => Effect.sync(() => this.#finishStoppedLater(agentId, game))),
      );
    });
  }

  #finishStoppedLater(agentId: string, game: SharedGame): void {
    if (this.#running) Effect.runFork(this.#finishStopped(agentId, game).pipe(Effect.ignore));
  }

  #finishStopped(agentId: string, game: SharedGame): Effect.Effect<void, StudioShareFailure> {
    return this.collectAnswers(agentId).pipe(
      Effect.flatMap((collected) =>
        collected
          ? this.#deleteLiveData(game).pipe(
              Effect.andThen(() => this.#options.store.forgetSite(game.siteId).pipe(rewrap)),
            )
          : Effect.void,
      ),
    );
  }

  liveData(agentId: string) {
    const link = this.#link(agentId);
    return link ? readLiveData(link).pipe(rewrap) : Effect.succeed(null);
  }

  resetLiveData(agentId: string, what: "shared" | "scores", key?: string): Effect.Effect<boolean, StudioShareFailure> {
    const link = this.#link(agentId);
    if (!link) return Effect.succeed(false);
    return resetLiveData(link, what, key).pipe(
      rewrap,
      Effect.map((done) => done !== null),
    );
  }

  allowsRemix(agentId: string): boolean {
    return this.#options.store.allowsRemix(agentId);
  }

  allowRemix(agentId: string, allow: boolean): Effect.Effect<void, StudioShareFailure> {
    return this.#options.store.allowRemix(agentId, allow).pipe(rewrap);
  }

  isCopied(agentId: string): boolean {
    return this.#options.store.isCopied(agentId);
  }

  markCopied(agentId: string): Effect.Effect<void, StudioShareFailure> {
    return this.#options.store.markCopied(agentId).pipe(rewrap);
  }

  copy(url: string, agent: AgentSummary, { godot }: { godot: boolean }): Effect.Effect<StudioCopyResult> {
    const { store, localSites } = this.#options;
    const link = sharedAppLink(url, localSites);
    if (!link) return Effect.succeed({ kind: "not-copied", problem: "closed" });
    return Effect.gen(function* (): Effect.fn.Return<StudioCopyResult, StudioRemixFailure | StudioShareFailure> {
      const remix = yield* fetchRemix(link);
      if (!remix) return { kind: "not-copied", problem: "closed" };
      if (isGodotRemix(remix) && !godot) return { kind: "not-copied", problem: "engine" };
      yield* requireEmptyProject(agent.workspacePath);
      yield* store.markCopied(agent.id).pipe(rewrap);
      yield* writeRemix(agent.workspacePath, remix);
      return { kind: "copied", name: remix.name || agent.name };
    }).pipe(
      Effect.catch(({ cause }) =>
        Effect.sync((): StudioCopyResult => {
          logger.warn("Could not copy a shared app.", { cause: toLogValue(cause) });
          return { kind: "not-copied", problem: "failed" };
        }),
      ),
    );
  }

  #link(agentId: string): LiveLink | undefined {
    const game = this.#options.store.get(agentId);
    if (!game?.live || isPastGrace(game.expiresAt)) return undefined;
    return { url: game.url, live: game.live };
  }

  #collectAll(): Effect.Effect<void> {
    return Effect.forEach(
      this.#options.store.liveGames(),
      ([agentId, game]) =>
        Effect.suspend(() => {
          if (!this.#running) return Effect.void;
          if (!game.stopped) return this.collectAnswers(agentId);
          return this.#finishStopped(agentId, game).pipe(Effect.ignore);
        }),
      { concurrency: COLLECTED_AT_ONCE, discard: true },
    );
  }

  readonly clearOldEndDates = Effect.fn("StudioGameSharing.clearOldEndDates")(function* (
    this: StudioGameSharing,
  ): Effect.fn.Return<void> {
    const { store } = this.#options;
    const ending = store.endingSites(Date.now() + SHARED_LINK_RENEW_MS);
    if (ending.length === 0) return;
    const endless = new Set((yield* this.#listedSites()).filter((site) => site.expiresAt === null).map(({ id }) => id));
    const online = ending.filter((siteId) => endless.has(siteId));
    if (online.length > 0) yield* store.clearEndDates(online).pipe(Effect.ignore);
  });

  #deleteLiveData({ url, live, expiresAt }: SharedGame): Effect.Effect<void> {
    if (!live || isPastGrace(expiresAt)) return Effect.void;
    return deleteLiveData({ url, live }).pipe(
      Effect.asVoid,
      Effect.catch(({ cause }) =>
        Effect.sync(() => logger.warn("Could not delete the data of a shared app.", { cause: toLogValue(cause) })),
      ),
    );
  }

  request(input: StudioShareInput, agent: AgentSummary): Effect.Effect<StudioShareResult, StudioShareFailure> {
    if (input.kind === "status") return this.#status(agent);
    if (!this.#options.signedIn()) return Effect.succeed({ kind: "refused", problem: "signIn" });
    return this.#change(input.kind, input.kind === "share" ? this.#shareUnlocked(agent) : this.#stopSharing(agent.id));
  }

  explore(
    input: StudioExploreHostInput,
    agent: AgentSummary,
  ): Effect.Effect<StudioExploreHostResult, StudioShareFailure> {
    if (input.kind === "status") return this.#exploreStatus(agent);
    if (input.kind === "statuses") return this.#sharedStatuses();
    if (!this.#options.signedIn()) return Effect.succeed({ kind: "refused", problem: "signIn" });
    if (input.kind === "liveBudget")
      return this.#changeExplore("liveBudget", this.#setLiveBudget(agent.id, input.liveCreditCap));
    if (input.kind === "buySiteSlot") return this.#changeExplore("buySiteSlot", this.#buySiteSlot(input.slots ?? 1));
    if (input.kind === "unpublish") return this.#changeExplore("unpublish", this.#unpublishExplore(agent.id));
    const { exploreApi } = this.#options;
    if (!exploreApi) return Effect.succeed({ kind: "unavailable" });
    const trimmedTitle = (input.title?.trim() || agent.name).slice(0, STUDIO_EXPLORE_TITLE_LIMIT).trim();
    const title = trimmedTitle || agent.name.slice(0, STUDIO_EXPLORE_TITLE_LIMIT);
    const description = input.description.trim();
    if (!description) return Effect.succeed({ kind: "refused", problem: "description" });
    if (containsPostSecret(title) || containsPostSecret(description))
      return Effect.succeed({ kind: "refused", problem: "secret" });
    const cover =
      input.coverBase64 !== undefined ? validateExploreCover(input.coverBase64, input.coverMimeType) : undefined;
    if (input.coverBase64 !== undefined && !cover) return Effect.succeed({ kind: "refused", problem: "cover" });
    return this.#changeExplore(
      "publish",
      this.#publishExplore(agent, exploreApi, {
        title,
        description,
        category: input.category,
        allowsRemix: input.allowsRemix,
        ...(cover ? { coverBase64: cover.base64, coverMimeType: cover.mimeType } : {}),
        ...(input.coverAspectRatio !== undefined ? { coverAspectRatio: input.coverAspectRatio } : {}),
        ...(input.keepCover !== undefined ? { keepCover: input.keepCover } : {}),
        ...(input.showCreatorAvatar !== undefined ? { showCreatorAvatar: input.showCreatorAvatar } : {}),
      }),
    );
  }

  #changeExplore(
    kind: StudioExploreHostInput["kind"],
    operation: Effect.Effect<StudioExploreHostResult, StudioShareFailure>,
  ): Effect.Effect<StudioExploreHostResult> {
    return this.#queue.withPermit(
      operation.pipe(
        Effect.catch(({ cause }) =>
          Effect.sync((): StudioExploreHostResult => {
            logger.warn("Could not change an App Studio explore listing.", { kind, cause: toLogValue(cause) });
            return { kind: "refused", problem: exploreProblem(cause) };
          }),
        ),
        Effect.uninterruptible,
      ),
    );
  }

  #change(
    kind: StudioShareInput["kind"],
    operation: Effect.Effect<StudioShareResult, StudioShareFailure>,
  ): Effect.Effect<StudioShareResult> {
    return this.#queue.withPermit(
      operation.pipe(
        Effect.catch(({ cause }) =>
          Effect.sync((): StudioShareResult => {
            logger.warn("Could not change a shared game.", { kind, cause: toLogValue(cause) });
            return { kind: "refused", problem: shareProblem(cause) };
          }),
        ),
        Effect.uninterruptible,
      ),
    );
  }

  removeAgent(agentId: string): Effect.Effect<void, StudioShareFailure> {
    return this.#queue.withPermit(
      Effect.suspend(() => {
        const game = this.#options.store.get(agentId);
        const forget = this.#options.store.forgetAgent(agentId).pipe(rewrap);
        if (!game) return forget;
        return this.#options.store.requestDelete(game).pipe(
          rewrap,
          Effect.andThen(() =>
            game.live && this.#options.signedIn() ? this.#deleteSite(game).pipe(Effect.ignore) : Effect.void,
          ),
          Effect.andThen(() => this.#deleteLiveData(game)),
          Effect.andThen(forget),
        );
      }).pipe(Effect.tap(() => Effect.sync(this.resumeDeletes))),
    );
  }

  forgetShares(): Effect.Effect<void, StudioShareFailure> {
    const { store } = this.#options;
    return this.#queue.withPermit(
      Effect.suspend(() =>
        Effect.forEach(store.liveGames(), ([agentId]) => this.collectAnswers(agentId), {
          concurrency: COLLECTED_AT_ONCE,
          discard: true,
        }),
      ).pipe(
        Effect.timeoutOption(LAST_COLLECT_TIMEOUT),
        Effect.andThen(() => store.forgetAll().pipe(rewrap)),
      ),
    );
  }

  resumeDeletes = (): void => {
    const { store, signedIn } = this.#options;
    if (!this.#running || !signedIn() || !store.pendingDeletes().length) return;
    Effect.runFork(
      this.#queue.withPermit(
        Effect.forEach(
          store.pendingDeletes(),
          (site) =>
            Effect.suspend(() => (this.#running && signedIn() ? this.#deleteSite(site) : Effect.void)).pipe(
              Effect.catch(({ cause }) =>
                Effect.sync(() => logger.warn("Could not delete a shared game.", { cause: toLogValue(cause) })),
              ),
            ),
          { discard: true },
        ),
      ),
    );
  };

  #active(agentId: string): SharedGame | undefined {
    const game = this.#options.store.get(agentId);
    return game && !game.stopped && !isExpired(game.expiresAt) ? game : undefined;
  }

  readonly #isCurrent = Effect.fn("StudioGameSharing.isCurrent")(function* (
    this: StudioGameSharing,
    agent: AgentSummary,
    game: SharedGame,
  ): Effect.fn.Return<boolean> {
    const html = yield* this.#page(agent).pipe(Effect.orElseSucceed(() => null));
    return (
      html !== null &&
      contentHash(hostedPage(html, agent.name)) === game.contentHash &&
      (game.remix ?? false) === this.allowsRemix(agent.id) &&
      (!!game.live || !!gamePageSource(html) || !usesLiveFeatures(html))
    );
  });

  readonly #status = Effect.fn("StudioGameSharing.status")(function* (
    this: StudioGameSharing,
    agent: AgentSummary,
  ): Effect.fn.Return<StudioShareResult> {
    const game = this.#active(agent.id);
    if (!game) return { kind: "private" };
    const current = yield* this.#isCurrent(agent, game);
    return { kind: "shared", url: game.url, expiresAt: game.expiresAt, current };
  });

  readonly #exploreStatus = Effect.fn("StudioGameSharing.exploreStatus")(function* (
    this: StudioGameSharing,
    agent: AgentSummary,
  ): Effect.fn.Return<StudioExploreHostResult> {
    const game = this.#active(agent.id);
    if (!game) {
      const html = yield* this.#page(agent).pipe(Effect.orElseSucceed(() => null));
      return {
        kind: "unlisted",
        live: html !== null && !gamePageSource(html) && usesLiveFeatures(html),
        liveCreditCap: 0,
      };
    }
    const live = Boolean(game.live);
    const usage = yield* this.#liveUsage(game);
    if (!game.explore) return { kind: "unlisted", live, ...usage };
    const current = yield* this.#isCurrent(agent, game);
    return {
      kind: "published",
      ...game.explore,
      url: game.url,
      expiresAt: game.expiresAt,
      current,
      live,
      ...usage,
    };
  });

  readonly #liveUsage = Effect.fn("StudioGameSharing.liveUsage")(function* (
    this: StudioGameSharing,
    game: SharedGame,
  ): Effect.fn.Return<{ liveCreditCap: number; liveCreditsUsed?: number }> {
    return liveUsageOf(game, game.live ? yield* this.#listedSites() : []);
  });

  readonly #listedSites = Effect.fn("StudioGameSharing.listedSites")(function* (
    this: StudioGameSharing,
  ): Effect.fn.Return<HostedSiteSummary[]> {
    const { sites, signedIn } = this.#options;
    if (!sites.list || !signedIn()) return [];
    const listed = yield* sites.list().pipe(Effect.orElseSucceed(() => ({ sites: [] })));
    return listed.sites;
  });

  readonly #sharedStatuses = Effect.fn("StudioGameSharing.sharedStatuses")(function* (
    this: StudioGameSharing,
  ): Effect.fn.Return<StudioExploreHostResult> {
    const items: StudioSharedSiteStatus[] = [];
    const shared = this.#options.store.allGames().filter(([, game]) => !game.stopped && !isExpired(game.expiresAt));
    const listed = shared.some(([, game]) => game.live) ? yield* this.#listedSites() : [];
    for (const [agentId, game] of shared) {
      const agent = this.#options.agent(agentId);
      if (!agent) continue;
      const current = yield* this.#isCurrent(agent, game);
      items.push({
        agentId,
        url: game.url,
        current,
        public: Boolean(game.explore),
        live: Boolean(game.live),
        ...liveUsageOf(game, listed),
      });
    }
    return { kind: "statuses", items };
  });

  readonly #setLiveBudget = Effect.fn("StudioGameSharing.setLiveBudget")(function* (
    this: StudioGameSharing,
    agentId: string,
    liveCreditCap: number,
  ): Effect.fn.Return<StudioExploreHostResult, StudioShareFailure> {
    const { store, sites } = this.#options;
    const game = this.#active(agentId);
    if (!game || !sites.setLiveCreditCap) return { kind: "unavailable" };
    const updated = yield* sites.setLiveCreditCap(game.siteId, liveCreditCap).pipe(
      Effect.catch((failure) => {
        if (isGone(failure.cause, game.expiresAt)) {
          return store.forgetSite(game.siteId).pipe(Effect.ignore, Effect.andThen(Effect.fail(failure)));
        }
        return Effect.fail(failure);
      }),
      rewrap,
    );
    const nextCap = updated.liveCreditCap ?? liveCreditCap;
    yield* store.set(agentId, { ...game, liveCreditCap: nextCap }).pipe(rewrap);
    return {
      kind: "liveBudget",
      liveCreditCap: nextCap,
      ...(updated.liveCreditsUsed === undefined ? {} : { liveCreditsUsed: updated.liveCreditsUsed }),
    };
  });

  readonly #buySiteSlot = Effect.fn("StudioGameSharing.buySiteSlot")(function* (
    this: StudioGameSharing,
    slots: number,
  ): Effect.fn.Return<StudioExploreHostResult, StudioShareFailure> {
    const { sites } = this.#options;
    if (!sites.buySiteSlots) return { kind: "unavailable" };
    const result = yield* sites.buySiteSlots(slots).pipe(rewrap);
    return { kind: "slotAdded", ...result };
  });

  readonly #publishExplore = Effect.fn("StudioGameSharing.publishExplore")(function* (
    this: StudioGameSharing,
    agent: AgentSummary,
    exploreApi: StudioExploreApi,
    input: Omit<StudioExplorePublishInput, "siteId">,
  ): Effect.fn.Return<StudioExploreHostResult, StudioShareFailure> {
    const allowedBefore = this.allowsRemix(agent.id);
    const restoreRemix = this.allowRemix(agent.id, allowedBefore).pipe(Effect.ignore);
    yield* this.allowRemix(agent.id, input.allowsRemix);
    const shared = yield* this.#shareUnlocked(agent).pipe(Effect.tapError(() => restoreRemix));
    if (shared.kind !== "shared") {
      yield* restoreRemix;
      return { kind: "refused", problem: shared.kind === "refused" ? shared.problem : "failed" };
    }
    const game = this.#active(agent.id);
    if (!game) return { kind: "refused", problem: "failed" };
    const app = yield* exploreApi.publish({ siteId: game.siteId, ...input }).pipe(Effect.mapError(exploreFailure));
    const explore: SharedGameExplore = {
      appId: app.id,
      title: app.title,
      description: app.description,
      category: app.category,
      coverUrl: app.coverUrl,
      coverAspectRatio: app.coverAspectRatio,
      allowsRemix: app.allowsRemix,
      remixes: app.remixes,
      featured: app.featured,
      updatedAt: app.updatedAt,
    };
    yield* this.#options.store.set(agent.id, { ...game, explore }).pipe(rewrap);
    return {
      kind: "published",
      ...explore,
      url: game.url,
      expiresAt: game.expiresAt,
      current: true,
      live: Boolean(game.live),
      liveCreditCap: game.liveCreditCap ?? 0,
    };
  });

  readonly #unpublishExplore = Effect.fn("StudioGameSharing.unpublishExplore")(function* (
    this: StudioGameSharing,
    agentId: string,
  ): Effect.fn.Return<StudioExploreHostResult, StudioShareFailure> {
    const { store, exploreApi } = this.#options;
    const game = store.get(agentId);
    if (game?.explore?.appId && exploreApi) {
      yield* exploreApi.unpublish(game.explore.appId).pipe(
        Effect.mapError(exploreFailure),
        Effect.catch((failure) => (isNotFound(failure.cause) ? Effect.void : Effect.fail(failure))),
      );
    }
    if (game?.explore) {
      const { explore: _, ...rest } = game;
      yield* store.set(agentId, rest).pipe(rewrap);
    }
    return { kind: "unlisted" };
  });

  readonly #shareUnlocked = Effect.fn("StudioGameSharing.share")(function* (
    this: StudioGameSharing,
    agent: AgentSummary,
  ): Effect.fn.Return<StudioShareResult, StudioShareFailure> {
    const { store } = this.#options;
    const previous = this.#active(agent.id);
    const source = yield* this.#page(agent);
    if (source === null) return { kind: "refused", problem: "empty" };
    const problem = yield* this.#pageProblem(agent, source);
    if (problem) return { kind: "refused", problem };
    const html = hostedPage(source, agent.name);
    const remix = this.allowsRemix(agent.id) ? yield* this.#remix(agent, source) : null;
    if (remix && "problem" in remix) return { kind: "refused", problem: remix.problem };
    const hashes = {
      contentHash: contentHash(html),
      ...(remix ? { remix: true, remixHash: contentHash(remix.text) } : {}),
    };
    const files: Record<string, string> = remix ? { [STUDIO_REMIX_FILE]: remix.text } : {};
    if (Buffer.byteLength(html) + Buffer.byteLength(remix?.text ?? "") > HOSTED_SITE_UPLOAD_LIMITS.totalBytes)
      return { kind: "refused", problem: "large" };
    if (!previous) yield* this.#requireCollectedAnswers(agent.id);
    const stopped = previous ? undefined : store.get(agent.id);
    if (stopped?.stopped) yield* this.#deleteLiveData(stopped);
    const live = usesLiveFeatures(source) ? (previous?.live ?? (yield* createLiveKeys().pipe(rewrap))) : undefined;
    if (previous && live && !previous.live)
      yield* store.set(agent.id, { ...previous, live, contentHash: "" }).pipe(rewrap);
    const title = agent.name.slice(0, TITLE_LIMIT);
    const site = yield* this.#publish(agent.id, { html, files }, title, live, previous);
    const parsedExpiresAt = site.expiresAt === null ? 0 : Date.parse(site.expiresAt);
    const expiresAt = Number.isFinite(parsedExpiresAt) ? parsedExpiresAt : 0;
    const explore =
      previous?.explore && site.id === previous.siteId
        ? { ...previous.explore, allowsRemix: this.allowsRemix(agent.id) }
        : undefined;
    const game: SharedGame = {
      siteId: site.id,
      url: site.url,
      expiresAt,
      live: live ?? previous?.live,
      liveCreditCap: site.liveCreditCap ?? previous?.liveCreditCap ?? 0,
      ...hashes,
      ...(explore ? { explore } : {}),
    };
    const saved =
      site.expiresAt === null || Number.isFinite(parsedExpiresAt)
        ? store.set(agent.id, game).pipe(rewrap)
        : Effect.fail(new StudioShareFailure({ cause: new Error("The site has an invalid end date.") }));
    yield* saved.pipe(
      Effect.tapError(() => (site.id === previous?.siteId ? Effect.void : this.#deleteSite(game).pipe(Effect.ignore))),
    );
    return { kind: "shared", url: game.url, expiresAt, current: true };
  });

  readonly #requireCollectedAnswers = Effect.fn("StudioGameSharing.requireCollectedAnswers")(function* (
    this: StudioGameSharing,
    agentId: string,
  ): Effect.fn.Return<void, StudioShareFailure> {
    if (!(yield* this.collectAnswers(agentId)))
      return yield* new StudioShareFailure({ cause: new Error("Some answers of the last link are not collected.") });
  });

  #stopSharing(agentId: string): Effect.Effect<StudioShareResult, StudioShareFailure> {
    return Effect.suspend(() => {
      const game = this.#options.store.get(agentId);
      const stopped = game && !game.stopped ? this.#deleteSite(game) : Effect.void;
      return stopped.pipe(Effect.as({ kind: "private" as const }));
    });
  }

  #deleteSite({
    siteId,
    expiresAt,
  }: Pick<SharedGame, "siteId" | "expiresAt">): Effect.Effect<void, StudioShareFailure> {
    const { sites } = this.#options;
    return sites.delete(siteId).pipe(
      Effect.catch((failure) => (isGone(failure.cause, expiresAt) ? Effect.void : Effect.fail(failure))),
      rewrap,
      Effect.andThen(() => this.siteDeleted(siteId)),
    );
  }

  #publish(
    agentId: string,
    { html, files }: { html: string; files: Record<string, string> },
    title: string,
    live: LiveKeys | undefined,
    previous: SharedGame | undefined,
  ) {
    const { sites, folder } = this.#options;
    return Effect.acquireUseRelease(
      io(async () => {
        await mkdir(folder, { recursive: true, mode: 0o700 });
        return mkdtemp(join(folder, "share-"));
      }),
      (directory) => {
        const input = { sourcePath: directory, title, description: SHARED_GAME_DESCRIPTION };
        const publish = sites.publish(input, [folder]);
        const publishAgain = (gone: SharedGame) =>
          this.#requireCollectedAnswers(agentId).pipe(
            Effect.andThen(() => this.#deleteLiveData(gone)),
            Effect.andThen(publish),
          );
        const write = (name: string, text: string) => writeFile(join(directory, name), text, { mode: 0o600 });
        return io(async () => {
          await write(WEB_GAME_FILE, live ? livePage(html, live) : html);
          if (live) await write(LIVE_APP_FILE, JSON.stringify(liveConfig(live)));
          for (const [name, text] of Object.entries(files)) await write(name, text);
        }).pipe(
          Effect.andThen(() =>
            previous === undefined
              ? publish
              : sites
                  .replace({ ...input, siteId: previous.siteId }, [folder])
                  .pipe(
                    Effect.catch((failure) =>
                      isGone(failure.cause, previous.expiresAt) ? publishAgain(previous) : Effect.fail(failure),
                    ),
                  ),
          ),
          rewrap,
        );
      },
      (directory) => io(() => rm(directory, { recursive: true, force: true })).pipe(Effect.ignore),
    );
  }

  #page(agent: AgentSummary): Effect.Effect<string | null, StudioShareFailure> {
    return io(async () => {
      try {
        const path = join(await realpath(agent.workspacePath), WEB_GAME_FILE);
        return (await readFile(path, HOSTED_SITE_UPLOAD_LIMITS.totalBytes * 4))?.toString("utf8") ?? null;
      } catch (error) {
        if (isMissingFileError(error)) return null;
        throw error;
      }
    });
  }

  #remix(
    agent: AgentSummary,
    html: string,
  ): Effect.Effect<{ text: string } | { problem: StudioShareProblem }, StudioShareFailure> {
    return io(async () => {
      const files = await remixSources(gameProject(agent), html);
      if (holdsSecret(files) || containsPostSecret(agent.name)) return { problem: "secret" };
      const text = remixFile({ name: agent.name, files });
      return text === null ? { problem: "failed" } : { text };
    });
  }

  #pageProblem(agent: AgentSummary, html: string): Effect.Effect<StudioShareProblem | undefined, StudioShareFailure> {
    return io(async () => {
      const source = gamePageSource(html);
      if (pageHoldsSecret(source ? gamePageWithoutPack(html) : html)) return "secret";
      if (!source) return undefined;
      const files = await gameSources(gameProject(agent));
      if (holdsSecret(files)) return "secret";
      return source === sourceHash(files) ? undefined : "failed";
    });
  }
}
