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

const READ_AGAIN_MS = 500;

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
  const [route, setRoute] = createSignal<RunnerSshRoute | null>(null);
  const shownCalls = createMemo(() => props.calls);
  const shownServer = createMemo(() => props.serverId);
  const shownRemote = createMemo(() => props.remote);

  createEffect(
    () => ({ calls: shownCalls(), serverId: shownServer(), remote: shownRemote() }),
    ({ calls, serverId, remote }) => {
      let current = true;
      let readTimer: number | undefined;
      const read = () => {
        readTimer = undefined;
        calls.getSharing(serverId).then(
          (next) => {
            if (current) setSharing(next);
          },
          () => undefined,
        );
        if (!remote) return;
        calls.sshRoutes().then(
          (routes) => {
            if (current) setRoute(routes.find((candidate) => candidate.serverId === serverId) ?? null);
          },
          () => undefined,
        );
      };
      setSharing(null);
      setRoute(null);
      read();
      const stop = calls.onChanged(() => {
        readTimer ??= window.setTimeout(read, READ_AGAIN_MS);
      });
      return () => {
        current = false;
        window.clearTimeout(readTimer);
        stop();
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
    <Show when={sharing() !== null || route() !== null}>
      <SettingsSection title={t("server.settings.runnerTitle")}>
        <ItemGroup class="settings-modal-card">
          <Show when={sharing()}>
            {(current) => (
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
            )}
          </Show>
          <Show when={props.remote}>
            <RunnerSshItem
              calls={props.calls}
              serverId={props.serverId}
              disabled={props.disabled}
              run={props.run}
              route={route()}
              onRoute={setRoute}
            />
          </Show>
        </ItemGroup>
      </SettingsSection>
    </Show>
  );
}

function RunnerSshItem(props: {
  calls: ServerRunnerCalls;
  serverId: string;
  disabled: boolean;
  run: (key: string, action: () => Promise<void>) => Promise<boolean>;
  route: RunnerSshRoute | null;
  onRoute: (route: RunnerSshRoute | null) => void;
}) {
  const { t, sourceText } = useText();
  const [address, setAddress] = createSignal("");

  function status(): string {
    const current = props.route;
    if (!current) return t("server.settings.runnerSshDescription");
    if (current.problem !== null) return sourceText(current.problem);
    return t(current.connected ? "server.settings.runnerSshConnected" : "server.settings.runnerSshConnecting", {
      address: current.address,
    });
  }

  function connect(): void {
    const { calls, serverId } = props;
    void props.run("runner-ssh", async () => {
      const route = await calls.connectSsh({ serverId, address: address().trim() });
      if (serverId !== props.serverId) return;
      props.onRoute(route);
      setAddress("");
    });
  }

  function remove(): void {
    const { calls, serverId } = props;
    void props.run("runner-ssh", async () => {
      await calls.disconnectSsh(serverId);
      if (serverId === props.serverId) props.onRoute(null);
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
          when={props.route}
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
