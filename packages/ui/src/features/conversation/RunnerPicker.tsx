import { type ChatRunner, HOME_COMPUTER, type RunnerSummary } from "@openbot/contracts/ipc";
import { DropdownMenu, LabelTooltip, LabelTooltipTrigger, Laptop, Server } from "@openbot/ui";
import { useText } from "@openbot/ui/text";
import { createSignal, For, Show } from "solid-js";
import { MenuMark } from "../../components/MenuMark";

export interface RunnerPickerProps {
  agentName: string;
  state: ChatRunner;
  runners: readonly RunnerSummary[];
  disabled?: boolean | undefined;
  onOpen: () => void;
  onChoose: (runnerId: string) => void;
  onMakeDefault: () => void;
}

export function RunnerPicker(props: RunnerPickerProps) {
  const { t } = useText();
  const [open, setOpen] = createSignal(false);
  const chosen = () => props.state.runnerId ?? HOME_COMPUTER;
  const remote = () => props.state.runnerId !== null;
  const isDefault = () => props.state.runnerId === props.state.agentRunnerId;
  const name = () => (remote() ? (props.state.runnerName ?? t("composer.runner.removed")) : t("composer.runner.home"));
  const label = () => {
    const { sync } = props.state;
    return sync ? t("composer.runner.copying", { done: sync.done, total: sync.total }) : name();
  };
  const tooltip = () => props.state.problem ?? t("composer.runner.runsOn", { name: name() });
  const shown = () => props.runners.filter((runner) => runner.enabled || !runner.online || runner.id === chosen());
  const status = (runner: RunnerSummary) => {
    if (!runner.online) return t("composer.runner.offline");
    if (!runner.supported) return t("composer.runner.update");
    if (!runner.enabled) return t("composer.runner.off");
    return runner.providers.length === 0 ? t("composer.runner.noProvider") : null;
  };
  return (
    <DropdownMenu.Root
      placement="top-end"
      gutter={8}
      modal={false}
      open={open()}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) props.onOpen();
      }}
    >
      <LabelTooltip content={tooltip()} disabled={open()}>
        <DropdownMenu.Trigger
          as={LabelTooltipTrigger}
          class="composer-runner"
          data-remote={remote() ? "" : undefined}
          data-problem={props.state.problem ? "" : undefined}
          aria-label={t("composer.runner.label", { name: name() })}
          disabled={props.disabled ?? false}
        >
          <Show when={remote()} fallback={<Laptop aria-hidden="true" />}>
            <Server aria-hidden="true" />
          </Show>
          <Show when={remote()}>
            <span class="composer-runner-name">{label()}</span>
          </Show>
        </DropdownMenu.Trigger>
      </LabelTooltip>
      <DropdownMenu.Portal>
        <DropdownMenu.Content aria-label={t("composer.runner.menu")}>
          <DropdownMenu.RadioGroup value={chosen()} onChange={(runnerId) => props.onChoose(runnerId)}>
            <DropdownMenu.RadioItem value={HOME_COMPUTER} closeOnSelect>
              <MenuMark on={!remote()} />
              <Laptop aria-hidden="true" />
              <span>{t("composer.runner.home")}</span>
              <span class="ui-menu-trailing">{props.state.homeName}</span>
            </DropdownMenu.RadioItem>
            <For each={shown()} keyed={(runner) => runner.id}>
              {(runner) => (
                <DropdownMenu.RadioItem
                  value={runner().id}
                  closeOnSelect
                  disabled={status(runner()) !== null && runner().id !== chosen()}
                >
                  <MenuMark on={runner().id === chosen()} />
                  <Server aria-hidden="true" />
                  <span>{runner().name}</span>
                  <Show when={status(runner())}>{(text) => <span class="ui-menu-trailing">{text()}</span>}</Show>
                </DropdownMenu.RadioItem>
              )}
            </For>
          </DropdownMenu.RadioGroup>
          <Show when={!isDefault()}>
            <DropdownMenu.Separator />
            <DropdownMenu.Item onSelect={() => props.onMakeDefault()}>
              <span>{t("composer.runner.makeDefault", { agent: props.agentName })}</span>
            </DropdownMenu.Item>
          </Show>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
