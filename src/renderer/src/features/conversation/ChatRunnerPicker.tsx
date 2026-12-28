import {
  type ChatRunner,
  HOME_COMPUTER,
  LOCAL_SERVER_ID,
  type OpenBotDesktopApi,
  type RunnerSummary,
  type ServerSummary,
} from "@openbot/contracts/ipc";
import { toast } from "@openbot/ui";
import { RunnerPicker } from "@openbot/ui/features/conversation/RunnerPicker";
import { useText } from "@openbot/ui/text";
import { createEffect, createMemo, createSignal, Show, untrack } from "solid-js";

const REMOTE_STATE_POLL_MS = 5_000;
const POLLS_PER_LIST = 6;
const LIST_AGAIN_MS = 1_000;

export type ChatRunnerCalls = Pick<OpenBotDesktopApi["runners"], "list" | "readChat" | "choose" | "onChanged">;

export function mayChooseRunner(server: Pick<ServerSummary, "kind" | "role"> | undefined): boolean {
  return server === undefined || server.kind === "local" || server.role === "owner";
}

export function ChatRunnerPicker(props: {
  calls: ChatRunnerCalls;
  serverId: string;
  agent: { id: string; name: string };
  taskId: string | null;
}) {
  const { t, errorMessage } = useText();
  const [state, setState] = createSignal<ChatRunner | null>(null);
  const [runners, setRunners] = createSignal<readonly RunnerSummary[]>([]);
  const calls = createMemo(() => props.calls);
  const serverId = createMemo(() => props.serverId);
  const agentId = createMemo(() => props.agent.id);
  const taskId = createMemo(() => props.taskId);
  const chat = () => ({ calls: calls(), serverId: serverId(), agentId: agentId(), taskId: taskId() });

  createEffect(chat, ({ calls, serverId, agentId, taskId }) => {
    let current = true;
    let listTimer: number | undefined;
    let polls = 0;
    const read = () => {
      calls.readChat({ agentId, taskId }, serverId).then(
        (next) => {
          if (current) setState(next);
        },
        () => undefined,
      );
    };
    const list = () => {
      calls.list(serverId).then(
        (next) => {
          if (current) setRunners(next);
        },
        () => undefined,
      );
    };
    setState(null);
    read();
    list();
    const stop = calls.onChanged(() => {
      read();
      listTimer ??= window.setTimeout(() => {
        listTimer = undefined;
        list();
      }, LIST_AGAIN_MS);
    });
    const poll =
      serverId === LOCAL_SERVER_ID
        ? undefined
        : window.setInterval(() => {
            if (document.hidden) return;
            read();
            polls += 1;
            if (polls % POLLS_PER_LIST === 0 && !untrack(runners).some((runner) => runner.enabled)) list();
          }, REMOTE_STATE_POLL_MS);
    return () => {
      current = false;
      window.clearInterval(poll);
      window.clearTimeout(listTimer);
      stop();
    };
  });

  function choose(target: "chat" | "agent", runnerId: string | null): void {
    const asked = chat();
    asked.calls.choose({ agentId: asked.agentId, taskId: asked.taskId, target, runnerId }, asked.serverId).then(
      (next) => {
        if (asked.agentId === agentId() && asked.taskId === taskId()) setState(next);
      },
      (error: unknown) => {
        toast.error(errorMessage(error, t("composer.runner.changeFailed")));
      },
    );
  }

  const shown = () => {
    const current = state();
    return current && (current.runnerId !== null || runners().some((runner) => runner.enabled)) ? current : null;
  };

  return (
    <Show when={shown()}>
      {(current) => (
        <RunnerPicker
          agentName={props.agent.name}
          state={current()}
          runners={runners()}
          onOpen={() => {
            const asked = chat();
            asked.calls.list(asked.serverId).then(
              (next) => {
                if (asked.serverId === serverId() && asked.calls === calls()) setRunners(next);
              },
              () => undefined,
            );
            asked.calls.readChat({ agentId: asked.agentId, taskId: asked.taskId }, asked.serverId).then(
              (next) => {
                if (asked.serverId === serverId() && asked.agentId === agentId() && asked.taskId === taskId())
                  setState(next);
              },
              () => undefined,
            );
          }}
          onChoose={(runnerId) => {
            const follows = runnerId === (current().agentRunnerId ?? HOME_COMPUTER);
            choose("chat", follows ? null : runnerId);
          }}
          onMakeDefault={() => choose("agent", current().runnerId)}
        />
      )}
    </Show>
  );
}
