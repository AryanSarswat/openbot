import type { ChatRunner, ChooseRunnerInput, RunnerChat, RunnerSharing, RunnerSummary } from "@openbot/contracts/ipc";
import {
  decodeChooseRunner,
  decodeRunnerChat,
  decodeRunnerSharing,
  RUNNER_CHOICES_ROUTES,
  RUNNER_SHARING_ROUTES,
} from "@openbot/contracts/team-protocol/runner-choices-v1";
import { sourceText } from "@openbot/i18n/source";
import { HttpError } from "./http-error";
import type { RouteOutcome, TeamApiRequestContext } from "./request-context";
import { readJson, validInput } from "./request-helpers";

export interface TeamApiRunnerChoices {
  list(): Promise<RunnerSummary[]>;
  read(chat: RunnerChat): ChatRunner;
  choose(input: ChooseRunnerInput): Promise<ChatRunner>;
}

export interface TeamApiRunnerSharing {
  read(): RunnerSharing;
  set(sharing: RunnerSharing): Promise<RunnerSharing>;
}

interface RunnerChoiceRoutes {
  choices: TeamApiRunnerChoices | undefined;
  sharing: TeamApiRunnerSharing | undefined;
}

const PATHS: ReadonlySet<string> = new Set([
  ...Object.values(RUNNER_CHOICES_ROUTES),
  ...Object.values(RUNNER_SHARING_ROUTES),
]);

export async function routeRunnerChoices(
  context: TeamApiRequestContext,
  { choices, sharing }: RunnerChoiceRoutes,
): Promise<RouteOutcome> {
  const { method, url, request, json, member, agentLevel } = context;
  if (method !== "POST" || !PATHS.has(url.pathname)) return "unmatched";
  const invalid = sourceText("error.team.requestFailed");
  const body = await readJson(request);
  if (sharing && url.pathname === RUNNER_SHARING_ROUTES.read) {
    requireOwner(member.role);
    return json(200, sharing.read());
  }
  if (sharing && url.pathname === RUNNER_SHARING_ROUTES.set) {
    requireOwner(member.role);
    return json(200, await sharing.set(validInput(decodeRunnerSharing, body, invalid)));
  }
  if (url.pathname === RUNNER_CHOICES_ROUTES.read) {
    const chat = validInput(decodeRunnerChat, body, invalid);
    if (agentLevel(chat.agentId) === "none") throw new HttpError(404, sourceText("error.team.agentNotFound"));
    return json(200, { chat: choices?.read(chat) ?? null });
  }
  requireOwner(member.role);
  if (url.pathname === RUNNER_CHOICES_ROUTES.list) return json(200, { runners: (await choices?.list()) ?? [] });
  if (!choices) throw new HttpError(400, sourceText("error.runner.choicesUnsupported"));
  return json(200, await choices.choose(validInput(decodeChooseRunner, body, invalid)));
}

function requireOwner(role: string): void {
  if (role !== "owner") throw new HttpError(403, sourceText("error.runner.ownerOnly"));
}
