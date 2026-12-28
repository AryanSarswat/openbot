import { type DynamicRecord, isDynamicRecord, isString } from "@openbot/contracts/runtime-values";
import type { RunnerProviderId } from "@openbot/contracts/team-protocol/runner-v1";

export const CLAUDE_THREAD = "session";

export interface TurnStart {
  readonly thread: string;
  readonly message: string | null;
}

export function parseLine(line: string): DynamicRecord | null {
  try {
    const value = JSON.parse(line);
    return isDynamicRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function fieldOf(value: unknown, key: string): string | null {
  const field = isDynamicRecord(value) ? value[key] : null;
  return isString(field) ? field : null;
}

export function turnStart(provider: RunnerProviderId, line: string): TurnStart | null {
  if (provider === "claude") {
    if (!line.startsWith('{"type":"user"')) return null;
    return { thread: CLAUDE_THREAD, message: fieldOf(parseLine(line), "uuid") };
  }
  if (!line.includes('"turn/start"')) return null;
  const message = parseLine(line);
  const thread = message?.method === "turn/start" ? fieldOf(message.params, "threadId") : null;
  return thread === null ? null : { thread, message: fieldOf(message?.params, "clientUserMessageId") };
}

export function turnEnd(provider: RunnerProviderId, line: string): string | null {
  if (provider === "claude") return line.startsWith('{"type":"result"') ? CLAUDE_THREAD : null;
  if (!line.includes('"turn/completed"')) return null;
  const message = parseLine(line);
  return message?.method === "turn/completed" ? fieldOf(message.params, "threadId") : null;
}

export function runKeyOf(provider: RunnerProviderId, agentId: string, args: readonly string[]): string | null {
  if (provider === "codex") return args[0] === "app-server" ? `codex:${agentId}` : null;
  for (const [index, argument] of args.entries()) {
    const [name, value] = argument.split("=", 2);
    if (name !== "--resume" && name !== "--session-id") continue;
    const session = value ?? args[index + 1];
    if (session && /^[A-Za-z0-9-]{8,64}$/u.test(session)) return `claude:${session}`;
  }
  return null;
}
