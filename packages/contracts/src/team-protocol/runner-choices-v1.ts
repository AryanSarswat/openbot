import type { ChatRunner, ChooseRunnerInput, RunnerChat, RunnerSharing, RunnerSummary } from "../ipc-runners";
import { isBoolean, isDynamicRecord, isNumber, isOneOf, isString } from "../runtime-values";
import { adminRoute, empty, type OptionalRouteCodec } from "./admin-wire";
import { RUNNER_LIMITS, RUNNER_PROVIDERS } from "./runner-v1";

export const RUNNER_CHOICES_ROUTES = {
  list: "/v1/runners/list",
  read: "/v1/runners/chat",
  choose: "/v1/runners/choose",
} as const;

export const RUNNER_SHARING_ROUTES = {
  read: "/v1/runner/sharing",
  set: "/v1/runner/sharing/set",
} as const;

const MAXIMUM_RUNNERS = 500;

function invalid(): never {
  throw new Error("Invalid runner choice.");
}

function identifier(value: unknown): string {
  return isString(value) && value.length > 0 && value.length <= RUNNER_LIMITS.id ? value : invalid();
}

function nullable<Value>(value: unknown, decode: (value: unknown) => Value): Value | null {
  return value === null ? null : decode(value);
}

function flag(value: unknown): boolean {
  return isBoolean(value) ? value : invalid();
}

function shortText(value: unknown): string {
  return isString(value) && value.length <= RUNNER_LIMITS.error ? value : invalid();
}

function count(value: unknown): number {
  return isNumber(value) && Number.isSafeInteger(value) && value >= 0 ? value : invalid();
}

export function decodeRunnerSummary(value: unknown): RunnerSummary {
  if (!isDynamicRecord(value) || !Array.isArray(value.providers)) return invalid();
  return {
    id: identifier(value.id),
    name: shortText(value.name),
    online: flag(value.online),
    supported: flag(value.supported),
    enabled: flag(value.enabled),
    providers: value.providers.filter((provider) => isOneOf(RUNNER_PROVIDERS, provider)),
  };
}

export function decodeRunnerList(value: unknown): { runners: RunnerSummary[] } {
  if (!isDynamicRecord(value) || !Array.isArray(value.runners) || value.runners.length > MAXIMUM_RUNNERS)
    return invalid();
  return { runners: value.runners.map(decodeRunnerSummary) };
}

export function decodeRunnerChat(value: unknown): RunnerChat {
  if (!isDynamicRecord(value)) return invalid();
  return { agentId: identifier(value.agentId), taskId: nullable(value.taskId, identifier) };
}

export function decodeChooseRunner(value: unknown): ChooseRunnerInput {
  if (!isDynamicRecord(value) || (value.target !== "chat" && value.target !== "agent")) return invalid();
  return { ...decodeRunnerChat(value), target: value.target, runnerId: nullable(value.runnerId, identifier) };
}

export function decodeChatRunner(value: unknown): ChatRunner {
  if (!isDynamicRecord(value)) return invalid();
  return {
    own: nullable(value.own, identifier),
    agentRunnerId: nullable(value.agentRunnerId, identifier),
    runnerId: nullable(value.runnerId, identifier),
    runnerName: nullable(value.runnerName, shortText),
    homeName: shortText(value.homeName),
    sync: nullable(value.sync, (sync) =>
      isDynamicRecord(sync) ? { done: count(sync.done), total: count(sync.total) } : invalid(),
    ),
    problem: nullable(value.problem, shortText),
  };
}

export function decodeChatRunnerReply(value: unknown): { chat: ChatRunner | null } {
  return isDynamicRecord(value) ? { chat: nullable(value.chat, decodeChatRunner) } : invalid();
}

export function decodeRunnerSharing(value: unknown): RunnerSharing {
  return isDynamicRecord(value) ? { enabled: flag(value.enabled) } : invalid();
}

export const RUNNER_CHOICES_CODECS: ReadonlyMap<string, OptionalRouteCodec> = new Map([
  [RUNNER_CHOICES_ROUTES.list, adminRoute(empty, decodeRunnerList)],
  [RUNNER_CHOICES_ROUTES.read, adminRoute(decodeRunnerChat, decodeChatRunnerReply)],
  [RUNNER_CHOICES_ROUTES.choose, adminRoute(decodeChooseRunner, decodeChatRunner)],
  [RUNNER_SHARING_ROUTES.read, adminRoute(empty, decodeRunnerSharing)],
  [RUNNER_SHARING_ROUTES.set, adminRoute(decodeRunnerSharing, decodeRunnerSharing)],
]);
