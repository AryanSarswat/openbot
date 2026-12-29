import type {
  OpenBotDesktopApi,
  RunnerSharing,
  RunnerSshAdded,
  RunnerSshProgress,
  RunnerSshRoute,
  RunnerSshStage,
  RunnerSummary,
} from "@openbot/contracts/ipc";
import { RUNNER_CAPABILITY } from "@openbot/contracts/team-protocol/runner-v1";
import type { AppTextKey } from "@openbot/i18n";
import {
  Alert,
  AlertActions,
  AlertContent,
  AlertDescription,
  AlertIcon,
  AlertTitle,
  Button,
  Field,
  FlaskConical,
  Input,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
  SettingsSection,
  Switch,
  Text,
} from "@openbot/ui";
import { useText } from "@openbot/ui/text";
import type { JSX } from "@solidjs/web";
import { createEffect, createStore, For, onCleanup, Show, untrack } from "solid-js";
import { serverSupportsCapability } from "./server-capabilities";
import type { ServerSettingsSectionHost } from "./server-settings-section";

const READ_AGAIN_MS = 500;

export type ServerRunnerCalls = Pick<
  OpenBotDesktopApi["runners"],
  | "addOverSsh"
  | "cancelAddOverSsh"
  | "connectSsh"
  | "disconnectSsh"
  | "getSharing"
  | "list"
  | "onChanged"
  | "onSshProgress"
  | "setSharing"
  | "sshRoutes"
>;

const STAGE_TEXT: Readonly<Record<RunnerSshStage, AppTextKey>> = {
  checking: "server.install.sshChecking",
  installing: "server.install.sshInstalling",
  waiting: "server.install.sshWaiting",
  connecting: "server.install.sshConnecting",
};

interface MissingOpenBot {
  state: Exclude<RunnerSshAdded["state"], "added">;
  address: string;
}

interface SharingState {
  sharing: RunnerSharing | null;
  routes: RunnerSshRoute[];
  computers: RunnerSummary[];
  host: string;
  port: string;
  user: string;
  progress: RunnerSshProgress | null;
  problem: string | null;
  missing: MissingOpenBot | null;
  addedId: string | null;
}

const newState = (): SharingState => ({
  sharing: null,
  routes: [],
  computers: [],
  host: "",
  port: "",
  user: "",
  progress: null,
  problem: null,
  missing: null,
  addedId: null,
});

export interface ServerSharingSection {
  available: () => boolean;
  Panel: () => JSX.Element;
  resetForServer(): void;
}

function sshAddress({ host, port, user }: Pick<SharingState, "host" | "port" | "user">): string {
  const place = host.trim();
  const shownPlace = port.trim() !== "" && place.includes(":") && !place.startsWith("[") ? `[${place}]` : place;
  return `${user.trim() === "" ? "" : `${user.trim()}@`}${shownPlace}${port.trim() === "" ? "" : `:${port.trim()}`}`;
}

export function createServerSharingSection(
  host: ServerSettingsSectionHost,
  visible: () => boolean,
): ServerSharingSection {
  const { t, sourceText, errorMessage } = useText();
  const { props, local, busy, run } = host;
  const [state, setState] = createStore<SharingState>(newState());
  let request = 0;

  const available = () =>
    Boolean(props.runner) && (local() || serverSupportsCapability(props.server, RUNNER_CAPABILITY));
  const isOtherComputer = () => props.server.kind === "remote" && props.server.thisComputer !== true;
  const serverRoute = () => state.routes.find((route) => route.serverId === props.server.id);
  const hasForm = () => local() || (isOtherComputer() && !serverRoute());

  function cancel(): void {
    request += 1;
    if (untrack(() => state.progress) === null) return;
    if (untrack(local)) void untrack(() => props.runner)?.cancelAddOverSsh();
    setState((draft) => {
      draft.progress = null;
    });
  }

  function resetForServer(): void {
    cancel();
    setState(newState);
  }
  onCleanup(cancel);

  createEffect(
    () => (props.open && visible() && available() ? { calls: props.runner, serverId: props.server.id } : null),
    (shown) => {
      const calls = shown?.calls;
      if (!shown || !calls) return;
      const { serverId } = shown;
      let current = true;
      let readTimer: number | undefined;
      const read = () => {
        readTimer = undefined;
        void calls.getSharing(serverId).then(
          (sharing) => {
            if (!current) return;
            setState((draft) => {
              draft.sharing = sharing;
            });
          },
          () => undefined,
        );
        void Promise.all([calls.sshRoutes(), untrack(local) ? calls.list(serverId) : []]).then(
          ([routes, computers]) => {
            if (!current) return;
            setState((draft) => {
              draft.routes = routes;
              draft.computers = computers;
            });
          },
          () => undefined,
        );
      };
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

  function saveSharing(enabled: boolean): void {
    const calls = props.runner;
    const serverId = props.server.id;
    if (!calls) return;
    void run("runner", async () => {
      const saved = await calls.setSharing({ enabled }, serverId);
      if (serverId !== props.server.id) return;
      setState((draft) => {
        draft.sharing = saved;
      });
    });
  }

  function disconnect(serverId: string): void {
    const calls = props.runner;
    if (!calls) return;
    void run("runner-ssh", async () => {
      await calls.disconnectSsh(serverId);
      setState((draft) => {
        draft.routes = draft.routes.filter((route) => route.serverId !== serverId);
        draft.addedId = null;
      });
    });
  }

  async function connect(address: string, install: boolean): Promise<void> {
    const calls = props.runner;
    const serverId = props.server.id;
    if (!calls || state.progress !== null) return;
    const adds = local();
    const current = ++request;
    setState((draft) => {
      draft.problem = null;
      draft.missing = null;
      draft.addedId = null;
      draft.progress = { stage: adds ? "checking" : "connecting", detail: null };
    });
    const stop = calls.onSshProgress((progress) => {
      if (current !== request || !adds) return;
      setState((draft) => {
        draft.progress = progress;
      });
    });
    try {
      const added: RunnerSshAdded = adds
        ? await calls.addOverSsh({ address, install })
        : { state: "added", serverId: (await calls.connectSsh({ serverId, address })).serverId };
      if (current !== request) return;
      const routes = await calls.sshRoutes();
      const computers = adds ? await calls.list(serverId) : [];
      if (current !== request) return;
      setState((draft) => {
        draft.progress = null;
        draft.routes = routes;
        draft.computers = computers;
        if (added.state === "added") {
          draft.addedId = added.serverId;
          draft.host = "";
          draft.port = "";
          draft.user = "";
        } else draft.missing = { state: added.state, address };
      });
    } catch (error) {
      if (current !== request) return;
      setState((draft) => {
        draft.progress = null;
        draft.problem = errorMessage(error, t("server.settings.sharingFailed"));
      });
    } finally {
      stop();
    }
  }

  const nameOf = (serverId: string) =>
    state.computers.find((computer) => computer.id === serverId)?.name ??
    state.routes.find((route) => route.serverId === serverId)?.address ??
    "";

  function routeStatus(route: RunnerSshRoute): string {
    if (route.problem !== null) return sourceText(route.problem);
    return t(route.connected ? "server.settings.runnerSshConnected" : "server.settings.runnerSshConnecting", {
      address: route.address,
    });
  }

  function computerStatus(serverId: string): string {
    const route = state.routes.find((candidate) => candidate.serverId === serverId);
    const computer = state.computers.find((candidate) => candidate.id === serverId);
    if (route && (!route.connected || !computer)) return routeStatus(route);
    if (!computer?.online) return t("composer.runner.offline");
    if (!computer.supported) return t("composer.runner.update");
    if (!computer.enabled) return t("composer.runner.off");
    if (computer.providers.length === 0) return t("composer.runner.noProvider");
    return route ? routeStatus(route) : t("server.settings.sharingReady");
  }

  const computerIds = () => [
    ...new Set([...state.computers.map(({ id }) => id), ...state.routes.map(({ serverId }) => serverId)]),
  ];

  function Computers() {
    return (
      <Show when={local() && computerIds().length > 0}>
        <SettingsSection title={t("server.settings.sharingComputers")}>
          <ItemGroup class="settings-modal-card">
            <For each={computerIds()}>
              {(serverId) => (
                <Item>
                  <ItemContent>
                    <ItemTitle>{nameOf(serverId)}</ItemTitle>
                    <ItemDescription>{computerStatus(serverId)}</ItemDescription>
                  </ItemContent>
                  <Show when={state.routes.some((route) => route.serverId === serverId)}>
                    <ItemActions>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={Boolean(busy())}
                        aria-label={t("server.settings.sharingRemoveSsh", { name: nameOf(serverId) })}
                        onClick={() => disconnect(serverId)}
                      >
                        {t("server.settings.runnerSshRemove")}
                      </Button>
                    </ItemActions>
                  </Show>
                </Item>
              )}
            </For>
          </ItemGroup>
        </SettingsSection>
      </Show>
    );
  }

  function SshForm() {
    const working = () => state.progress !== null;
    const submit = (event: SubmitEvent) => {
      event.preventDefault();
      if (state.host.trim() !== "") void connect(sshAddress(state), false);
    };
    return (
      <SettingsSection title={t("server.settings.sharingAdd")}>
        <form class="server-sharing-form" onSubmit={submit}>
          <div class="server-sharing-fields">
            <Field label={t("server.settings.sharingHost")}>
              <Input
                placeholder="203.0.113.7"
                value={state.host}
                disabled={working()}
                autocomplete="off"
                spellcheck={false}
                onInput={(event) => {
                  const { value } = event.currentTarget;
                  setState((draft) => {
                    draft.host = value;
                  });
                }}
              />
            </Field>
            <Field label={t("server.settings.sharingPort")}>
              <Input
                placeholder="22"
                inputmode="numeric"
                value={state.port}
                disabled={working()}
                autocomplete="off"
                onInput={(event) => {
                  const { value } = event.currentTarget;
                  setState((draft) => {
                    draft.port = value;
                  });
                }}
              />
            </Field>
            <Field label={t("server.settings.sharingUser")}>
              <Input
                value={state.user}
                disabled={working()}
                autocomplete="off"
                spellcheck={false}
                onInput={(event) => {
                  const { value } = event.currentTarget;
                  setState((draft) => {
                    draft.user = value;
                  });
                }}
              />
            </Field>
          </div>
          <div class="server-sharing-actions">
            <div class="server-sharing-status" aria-live="polite">
              <Show
                when={state.progress}
                fallback={
                  <Text variant="caption" tone="muted">
                    {state.addedId === null
                      ? t(local() ? "server.settings.sharingSshHint" : "server.settings.runnerSshDescription")
                      : t("server.settings.sharingAdded", { name: nameOf(state.addedId) })}
                  </Text>
                }
              >
                {(progress) => (
                  <>
                    <Text>{t(STAGE_TEXT[progress().stage])}</Text>
                    <Text variant="caption" tone="muted">
                      {progress().detail}
                    </Text>
                  </>
                )}
              </Show>
            </div>
            <Show
              when={working() && local()}
              fallback={
                <Button type="submit" disabled={working() || Boolean(busy()) || state.host.trim() === ""}>
                  {t("server.settings.runnerSshConnect")}
                </Button>
              }
            >
              <Button type="button" variant="secondary" onClick={cancel}>
                {t("common.cancel")}
              </Button>
            </Show>
          </div>
        </form>
        <Show when={state.problem}>
          {(problem) => (
            <Alert tone="danger" role="alert">
              <AlertContent>
                <AlertDescription>{problem()}</AlertDescription>
              </AlertContent>
            </Alert>
          )}
        </Show>
        <Show when={state.missing}>
          {(missing) => (
            <Alert>
              <AlertContent>
                <AlertDescription>
                  {t(
                    missing().state === "signedOut"
                      ? "server.settings.sharingSignedOut"
                      : "server.settings.sharingNotInstalled",
                    { address: missing().address },
                  )}
                </AlertDescription>
              </AlertContent>
              <AlertActions>
                <Button size="sm" onClick={() => void connect(missing().address, true)}>
                  {t(
                    missing().state === "signedOut"
                      ? "server.settings.sharingSignIn"
                      : "server.settings.sharingInstall",
                  )}
                </Button>
              </AlertActions>
            </Alert>
          )}
        </Show>
      </SettingsSection>
    );
  }

  function Panel() {
    return (
      <>
        <Alert>
          <AlertIcon>
            <FlaskConical />
          </AlertIcon>
          <AlertContent>
            <AlertTitle>{t("server.settings.experimentalTitle")}</AlertTitle>
            <AlertDescription>{t("server.settings.sharingExperimental")}</AlertDescription>
          </AlertContent>
        </Alert>
        <Computers />
        <Show when={hasForm()}>
          <SshForm />
        </Show>
        <Show when={isOtherComputer() && serverRoute()}>
          {(route) => (
            <SettingsSection title={t("server.settings.runnerSsh")}>
              <ItemGroup class="settings-modal-card">
                <Item>
                  <ItemContent>
                    <ItemTitle>{route().address}</ItemTitle>
                    <ItemDescription>{routeStatus(route())}</ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={Boolean(busy())}
                      onClick={() => disconnect(route().serverId)}
                    >
                      {t("server.settings.runnerSshRemove")}
                    </Button>
                  </ItemActions>
                </Item>
              </ItemGroup>
            </SettingsSection>
          )}
        </Show>
        <Show when={state.sharing}>
          {(sharing) => (
            <SettingsSection title={t("server.settings.runnerTitle")}>
              <ItemGroup class="settings-modal-card">
                <Item>
                  <ItemContent>
                    <ItemTitle id="server-settings-runner-label">{t("server.settings.runner")}</ItemTitle>
                    <ItemDescription>{t("server.settings.runnerDescription")}</ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <Switch
                      checked={sharing().enabled}
                      disabled={Boolean(busy())}
                      onChange={saveSharing}
                      aria-labelledby="server-settings-runner-label"
                    />
                  </ItemActions>
                </Item>
              </ItemGroup>
            </SettingsSection>
          )}
        </Show>
      </>
    );
  }

  return { available, Panel, resetForServer };
}
