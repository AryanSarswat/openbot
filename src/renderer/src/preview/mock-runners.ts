import {
  type ChatRunner,
  HOME_COMPUTER,
  type OpenBotDesktopApi,
  type RunnerSshRoute,
  type RunnerSummary,
} from "@openbot/contracts/ipc";

const RUNNERS: readonly RunnerSummary[] = [
  {
    id: "server-office",
    name: "Office PC",
    online: true,
    supported: true,
    enabled: true,
    providers: ["claude", "codex"],
  },
  { id: "server-vps", name: "Build VPS", online: false, supported: true, enabled: false, providers: [] },
];

export function createMockRunners(): OpenBotDesktopApi["runners"] {
  const sshRoutes = new Map<string, RunnerSshRoute>();
  const agents = new Map<string, string>();
  const chats = new Map<string, string>();
  const listeners = new Set<() => void>();
  const sharing = new Set<string>();
  const key = (agentId: string, taskId: string | null) => JSON.stringify([agentId, taskId]);
  const read = (agentId: string, taskId: string | null): ChatRunner => {
    const agentRunnerId = agents.get(agentId) ?? null;
    const chosen = chats.get(key(agentId, taskId)) ?? agentRunnerId;
    const runnerId = chosen === HOME_COMPUTER ? null : chosen;
    return {
      agentRunnerId,
      runnerId,
      runnerName: RUNNERS.find((runner) => runner.id === runnerId)?.name ?? null,
      homeName: "MacBook Pro",
      sync: null,
      problem: null,
    };
  };
  return {
    list: async () =>
      RUNNERS.map((runner) =>
        sshRoutes.has(runner.id)
          ? { ...runner, online: true, enabled: true, providers: ["claude", "codex"] }
          : structuredClone(runner),
      ),
    readChat: async ({ agentId, taskId }) => read(agentId, taskId),
    choose: async ({ agentId, taskId, target, runnerId }) => {
      const choices = target === "agent" ? agents : chats;
      const choiceKey = target === "agent" ? agentId : key(agentId, taskId);
      if (runnerId === null) choices.delete(choiceKey);
      else choices.set(choiceKey, runnerId);
      for (const listener of listeners) listener();
      return read(agentId, taskId);
    },
    getSharing: async (serverId) => ({ enabled: sharing.has(serverId) }),
    setSharing: async ({ enabled }, serverId) => {
      if (enabled) sharing.add(serverId);
      else sharing.delete(serverId);
      return { enabled };
    },
    sshHosts: async () => [
      { name: "build-vps", detail: "deploy@203.0.113.7:2222" },
      { name: "studio", detail: "studio.example.com" },
      { name: "198.51.100.20", detail: null },
    ],
    sshRoutes: async () => structuredClone([...sshRoutes.values()]),
    connectSsh: async ({ serverId, address }) => {
      const route: RunnerSshRoute = { serverId, address, connected: true, problem: null };
      sshRoutes.set(serverId, route);
      return structuredClone(route);
    },
    disconnectSsh: async (serverId) => {
      sshRoutes.delete(serverId);
    },
    addOverSsh: async ({ address, install }) => {
      if (!install) return { state: "notInstalled" };
      const serverId = "server-vps";
      sshRoutes.set(serverId, { serverId, address, connected: true, problem: null });
      return { state: "added", serverId };
    },
    cancelAddOverSsh: async () => undefined,
    onSshProgress: () => () => undefined,
    onChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
