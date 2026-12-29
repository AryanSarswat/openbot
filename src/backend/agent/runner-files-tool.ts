import { type AgentSummary, workspaceAccessEnforced } from "@openbot/contracts/ipc";
import { isRunnerPath } from "@openbot/contracts/team-protocol/runner-v1";
import { Effect } from "effect";
import type { DynamicToolResult } from "../protocol";
import type { RunnerFailure } from "../runners/runner-failure";
import { openBotToolFailure, openBotToolResult } from "./openbot-tool-result";

export interface AgentFilesPort {
  fetch(
    owner: AgentSummary,
    reader: AgentSummary,
    path: string,
  ): Effect.Effect<{ path: string; files: number; copy: boolean }, RunnerFailure>;
}

export const handleGetAgentFiles = Effect.fn("RunnerFilesTool.handle")(function* (
  request: { agentId: string; path: string },
  reader: AgentSummary | undefined,
  agents: readonly AgentSummary[],
  files: AgentFilesPort | null,
) {
  if (!isRunnerPath(request.path))
    return openBotToolFailure("Give a path inside the workspace of the agent, such as reports/may.md.");
  if (!files || !reader) return openBotToolFailure("This OpenBot has no runners. Open the file at its own path.");
  if (workspaceAccessEnforced(reader))
    return openBotToolFailure(
      "You can use only your workspace and the shared folder. Ask the agent to share the file.",
    );
  const owner = agents.find((agent) => agent.id === request.agentId);
  if (!owner) return openBotToolFailure("No agent has this id. Call list_agents.");
  return yield* files.fetch(owner, reader, request.path).pipe(
    Effect.map(
      ({ path, files: count, copy }): DynamicToolResult =>
        openBotToolResult({
          path,
          files: count,
          ...(copy
            ? {
                note: "This is a copy. Your changes to it do not reach the agent. Put changed files in the shared folder.",
              }
            : {}),
        }),
    ),
    Effect.catch(({ cause }) =>
      Effect.succeed(openBotToolFailure(cause instanceof Error ? cause.message : String(cause))),
    ),
  );
});

export const DELEGATION_ON_RUNNER_REFUSED =
  "openbot.delegate_task starts a subagent on the OpenBot computer, not on yours, so it cannot work with your files or commands. Use your own subagents, do the task yourself, or call it again with tools: false for pure reasoning.";

export function runnerInstructions(runnerName: string, homeName: string): string {
  return [
    "## Your computer",
    `You run on the computer "${runnerName}". OpenBot itself runs on "${homeName}".`,
    "Your commands, files and git act on your computer. OpenBot copies your workspace and the shared folder between the two computers before, during and after each turn, so use them for every file that must stay. node_modules, virtual environments and caches are not copied.",
    `Every other folder of the user, also one that the user gave you, is only on "${homeName}". You cannot read or change it from your computer: say so when a task needs it.`,
    "OpenBot tools, connected apps and the browser act on the OpenBot computer, not on yours. Memories and chats are the same for all agents.",
    `Another agent's workspace is not on your computer. Get its files with openbot.read_agent: pass its agentId and path, such as reports/may.md.`,
  ].join("\n");
}
