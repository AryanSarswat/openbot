import type { RunnerProviderId } from "./team-protocol/runner-v1";

export const HOME_COMPUTER = "home";

export type RunnerSummary = {
  id: string;
  name: string;
  online: boolean;
  supported: boolean;
  enabled: boolean;
  providers: RunnerProviderId[];
};

export type RunnerChat = {
  agentId: string;
  taskId: string | null;
};

export type ChatRunner = {
  agentRunnerId: string | null;
  runnerId: string | null;
  runnerName: string | null;
  homeName: string;
  sync: { done: number; total: number } | null;
  problem: string | null;
};

export type RunnerChoiceTarget = "chat" | "agent";

export type ChooseRunnerInput = RunnerChat & {
  target: RunnerChoiceTarget;
  runnerId: string | null;
};

export type RunnerSharing = {
  enabled: boolean;
};

export interface RunnerSshRoute {
  serverId: string;
  address: string;
  connected: boolean;
  problem: string | null;
}

export interface ConnectRunnerSshInput {
  serverId: string;
  address: string;
}

export interface RunnerSshHost {
  name: string;
  detail: string | null;
}

export interface AddRunnerSshInput {
  address: string;
  install: boolean;
}

export type RunnerSshAdded = { state: "added"; serverId: string } | { state: "notInstalled" | "signedOut" };

export const RUNNER_SSH_STAGES = ["checking", "installing", "waiting", "connecting"] as const;
export type RunnerSshStage = (typeof RUNNER_SSH_STAGES)[number];

export interface RunnerSshProgress {
  stage: RunnerSshStage;
  detail: string | null;
}
