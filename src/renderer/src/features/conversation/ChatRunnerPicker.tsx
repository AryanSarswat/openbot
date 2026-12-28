import { type ChatRunner, HOME_COMPUTER, type OpenBotDesktopApi, type RunnerSummary } from "@openbot/contracts/ipc";
import { toast } from "@openbot/ui";
import { RunnerPicker } from "@openbot/ui/features/conversation/RunnerPicker";
import { useText } from "@openbot/ui/text";
import { createEffect, createMemo, createSignal, Show } from "solid-js";

export type ChatRunnerCalls = Pick<OpenBotDesktopApi["runners"], "list" | "readChat" | "choose" | "onChanged">;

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
      list();
    });
    return () => {
      current = false;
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
            asked.calls.list(asked.serverId).then(setRunners, () => undefined);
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
