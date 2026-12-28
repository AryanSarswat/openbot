import type { OpenBotDesktopApi, RunnerSharing, RunnerSshRoute } from "@openbot/contracts/ipc";
import {
  Button,
  Input,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
  SettingsSection,
  Switch,
} from "@openbot/ui";
import { useText } from "@openbot/ui/text";
import { createEffect, createMemo, createSignal, Show } from "solid-js";

export type ServerRunnerCalls = Pick<
  OpenBotDesktopApi["runners"],
  "connectSsh" | "disconnectSsh" | "getSharing" | "onChanged" | "setSharing" | "sshRoutes"
>;

export function ServerRunnerSetting(props: {
  calls: ServerRunnerCalls;
  serverId: string;
  remote: boolean;
  disabled: boolean;
  run: (key: string, action: () => Promise<void>) => Promise<boolean>;
}) {
  const { t } = useText();
  const [sharing, setSharing] = createSignal<RunnerSharing | null>(null);
  const shownCalls = createMemo(() => props.calls);
  const shownServer = createMemo(() => props.serverId);

  createEffect(
    () => ({ calls: shownCalls(), serverId: shownServer() }),
    ({ calls, serverId }) => {
      let current = true;
      setSharing(null);
      calls.getSharing(serverId).then(
        (next) => {
          if (current) setSharing(next);
        },
        () => undefined,
      );
      return () => {
        current = false;
      };
    },
  );

  function save(enabled: boolean): void {
    const { calls, serverId } = props;
    void props.run("runner", async () => {
      const saved = await calls.setSharing({ enabled }, serverId);
      if (serverId === props.serverId) setSharing(saved);
    });
  }

  return (
    <Show when={sharing()}>
      {(current) => (
        <SettingsSection title={t("server.settings.runnerTitle")}>
          <ItemGroup class="settings-modal-card">
            <Item>
              <ItemContent>
                <ItemTitle id="server-settings-runner-label">{t("server.settings.runner")}</ItemTitle>
                <ItemDescription>{t("server.settings.runnerDescription")}</ItemDescription>
              </ItemContent>
              <ItemActions>
                <Switch
                  checked={current().enabled}
                  disabled={props.disabled}
                  onChange={save}
                  aria-labelledby="server-settings-runner-label"
                />
              </ItemActions>
            </Item>
            <Show when={props.remote}>
              <RunnerSshItem calls={props.calls} serverId={props.serverId} disabled={props.disabled} run={props.run} />
            </Show>
          </ItemGroup>
        </SettingsSection>
      )}
    </Show>
  );
}

function RunnerSshItem(props: {
  calls: ServerRunnerCalls;
  serverId: string;
  disabled: boolean;
  run: (key: string, action: () => Promise<void>) => Promise<boolean>;
}) {
  const { t, sourceText } = useText();
  const [route, setRoute] = createSignal<RunnerSshRoute | null>(null);
  const [address, setAddress] = createSignal("");
  const shownCalls = createMemo(() => props.calls);
  const shownServer = createMemo(() => props.serverId);

  createEffect(
    () => ({ calls: shownCalls(), serverId: shownServer() }),
    ({ calls, serverId }) => {
      let current = true;
      const read = () => {
        calls.sshRoutes().then(
          (routes) => {
            if (current) setRoute(routes.find((candidate) => candidate.serverId === serverId) ?? null);
          },
          () => undefined,
        );
      };
      read();
      const stop = calls.onChanged(read);
      return () => {
        current = false;
        stop();
      };
    },
  );

  function status(): string {
    const current = route();
    if (!current) return t("server.settings.runnerSshDescription");
    if (current.problem !== null) return sourceText(current.problem);
    return t(current.connected ? "server.settings.runnerSshConnected" : "server.settings.runnerSshConnecting", {
      address: current.address,
    });
  }

  function connect(): void {
    const { calls, serverId } = props;
    void props.run("runner-ssh", async () => {
      setRoute(await calls.connectSsh({ serverId, address: address().trim() }));
      setAddress("");
    });
  }

  function remove(): void {
    const { calls, serverId } = props;
    void props.run("runner-ssh", async () => {
      await calls.disconnectSsh(serverId);
      setRoute(null);
    });
  }

  return (
    <Item>
      <ItemContent>
        <ItemTitle>{t("server.settings.runnerSsh")}</ItemTitle>
        <ItemDescription>{status()}</ItemDescription>
      </ItemContent>
      <ItemActions>
        <Show
          when={route()}
          fallback={
            <>
              <Input
                aria-label={t("server.install.sshAddress")}
                placeholder={t("server.install.sshPlaceholder")}
                value={address()}
                disabled={props.disabled}
                autocomplete="off"
                spellcheck={false}
                onInput={(event) => setAddress(event.currentTarget.value)}
              />
              <Button
                variant="secondary"
                size="sm"
                disabled={props.disabled || address().trim() === ""}
                onClick={connect}
              >
                {t("server.settings.runnerSshConnect")}
              </Button>
            </>
          }
        >
          <Button variant="secondary" size="sm" disabled={props.disabled} onClick={remove}>
            {t("server.settings.runnerSshRemove")}
          </Button>
        </Show>
      </ItemActions>
    </Item>
  );
}
