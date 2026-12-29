import type {
  GameProblem,
  SaveGameAppResult,
  StudioShareInput,
  StudioStarterApp,
} from "@openbot/contracts/game-studio";
import { sharedAppLink } from "@openbot/contracts/game-studio";
import { INPUT_LIMITS } from "@openbot/contracts/input-limits";
import type {
  AgentStatus,
  ClientAgentModelOption,
  ClientAgentSummary,
  CreateAgentInput,
  CustomProviderSummary,
  ServerSummary,
} from "@openbot/contracts/ipc";
import type { StudioAppResult, StudioCopyProblem } from "@openbot/contracts/studio-apps";
import type { StudioExploreApp, StudioExploreHostInput } from "@openbot/contracts/studio-explore";
import { STUDIO_APPS_CAPABILITY } from "@openbot/contracts/team-protocol/studio-apps-v1";
import { STUDIO_EXPLORE_CAPABILITY } from "@openbot/contracts/team-protocol/studio-explore-v1";
import { STUDIO_HISTORY_CAPABILITY } from "@openbot/contracts/team-protocol/studio-history-v1";
import { STUDIO_SHARE_CAPABILITY } from "@openbot/contracts/team-protocol/studio-share-v1";
import { toast } from "@openbot/ui";
import { findModelOption } from "@openbot/ui/components/provider-accounts";
import type { CreationPreference, DevelopmentCreation } from "@openbot/ui/features/agents/agent-creation-model";
import { createFirstAgentDraft } from "@openbot/ui/features/agents/FirstAgentSetup";
import { GameStudio, StudioFrame, type StudioSharedProjectState } from "@openbot/ui/features/game-studio/GameStudio";
import "@openbot/ui/features/agent-dock/agent-dock.css";
import "@openbot/ui/features/game-studio/game-studio.css";
import "@openbot/ui/features/game-studio/site-modal.css";
import { STARTERS } from "@openbot/ui/features/game-studio/starters";
import type { SidebarAgentState } from "@openbot/ui/features/sidebar/sidebar-types";
import { useText } from "@openbot/ui/text";
import { type ComponentProps, createEffect, createMemo, createSignal, Show, untrack } from "solid-js";
import { actionToast } from "../../action-toast";
import { createScopeGuard } from "../../scope-lifetime";
import { deviceSendShortcut } from "../../send-shortcut-preference";
import { type ConversationRuntime, conversationRuntime } from "../conversation/conversation-runtime";
import { serverRoleCanAdminister, serverSupportsCapability } from "../servers/server-capabilities";
import { createNarrowWindow } from "../window/narrow-window";
import { AppStudioProject } from "./AppStudioProject";
import { GameStudioExplorePanel } from "./GameStudioExplorePanel";
import { createGameEngineStatus } from "./game-engine-status";
import {
  copyProblem,
  savedAppProblem,
  trackExploreView,
  trackedExploreHost,
  trackedShare,
  trackedStudioAction,
} from "./game-studio-analytics";
import type { GameStudioDraft, StudioModelChoice } from "./game-studio-draft";
import { GAME_STUDIO_PROMPT } from "./game-studio-prompt";
import { createStudioAnswers } from "./studio-answers";
import { createStudioAppData } from "./studio-app-data";
import { createStudioCoverCapture } from "./studio-cover-capture";
import { resolveStudioModel } from "./studio-model";
import type { StudioProject, StudioProjectPort } from "./studio-project-port";
import { readStudioListHidden, writeStudioListHidden } from "./studio-projects-storage";
import { createStudioVoice } from "./studio-voice";

const SAVE_PROBLEM_TEXT = {
  offline: "app.gameStudio.saveAppFailed",
  space: "app.gameStudio.computerFull",
  broken: "app.gameStudio.saveAppBroken",
} as const satisfies Record<GameProblem, string>;

const COPY_PROBLEM_TEXT = {
  closed: "app.gameStudio.copyClosed",
  engine: "app.gameStudio.copyEngine",
  failed: "app.gameStudio.copyFailed",
} as const satisfies Record<StudioCopyProblem, string>;

function gameTitle(base: string, names: readonly string[]) {
  let name = base;
  for (let index = 2; names.includes(name); index++) name = `${base} ${index}`;
  return name;
}

const READY_PROJECTS = 5;

function newestFirst(projects: readonly StudioProject[]) {
  const time = (project: StudioProject) => (project.updatedAt ? Date.parse(project.updatedAt) : Number.MAX_VALUE);
  return [...projects].sort((first, second) => time(second) - time(first));
}

export interface StudioScreenProps {
  projects: readonly StudioProject[];
  states?: Readonly<Record<string, SidebarAgentState>> | undefined;
  port: StudioProjectPort;
  server: ServerSummary | undefined;
  draft: GameStudioDraft;
  ready: boolean;
  models: ClientAgentModelOption[];
  status: AgentStatus;
  preference: CreationPreference | null;
  development?: DevelopmentCreation | null | undefined;
  customProviders?: readonly CustomProviderSummary[] | undefined;
  agentNames: string[];
  runtime?: ConversationRuntime;
  create: (input: CreateAgentInput) => Promise<ClientAgentSummary>;
  onCreated: (agent: ClientAgentSummary) => void;
  onConnect?: (() => void) | undefined;
}

function supportsStudioApps(props: StudioScreenProps) {
  return props.ready && !!props.server && serverSupportsCapability(props.server, STUDIO_APPS_CAPABILITY);
}

function stillStarting(status: AgentStatus) {
  return (
    status.phase === "idle" ||
    status.phase === "starting" ||
    status.phase === "restarting" ||
    !!status.providers?.some(({ state }) => state === "checking" || state === "not-started")
  );
}

export function GameStudioScreen(props: StudioScreenProps) {
  const { t, errorMessage } = useText();
  const mounted = createScopeGuard();
  const draft = untrack(() => props.draft);
  const narrow = createNarrowWindow();
  const [listHidden, setListHidden] = createSignal(readStudioListHidden());
  const [exploreRefresh, setExploreRefresh] = createSignal(0);
  const [sharedStates, setSharedStates] = createSignal<Readonly<Record<string, StudioSharedProjectState>>>({});
  let sharedRefreshToken = 0;
  function refreshSharedStates(firstId = props.projects[0]?.id, enabled = supportsExploreHost()) {
    const host = props.port.exploreHost;
    if (!firstId || !host || !enabled) {
      setSharedStates({});
      return;
    }
    const token = ++sharedRefreshToken;
    void host({ kind: "statuses", agentId: firstId })
      .then((result) => {
        if (!mounted() || token !== sharedRefreshToken || result.kind !== "statuses") return;
        const next: Record<string, StudioSharedProjectState> = {};
        for (const item of result.items) {
          next[item.agentId] = {
            current: item.current,
            public: item.public,
            live: item.live,
            liveCreditCap: item.liveCreditCap,
            liveCreditsUsed: item.liveCreditsUsed ?? 0,
          };
        }
        setSharedStates(next);
      })
      .catch(() => undefined);
  }
  function hideList(hidden: boolean) {
    setListHidden(hidden);
    writeStudioListHidden(hidden);
  }
  const [historyId, setHistoryId] = createSignal<string | null>(null);
  const supportsHistory = () =>
    props.ready && !!props.server && serverSupportsCapability(props.server, STUDIO_HISTORY_CAPABILITY);
  const supportsShare = () =>
    props.ready && !!props.server && serverSupportsCapability(props.server, STUDIO_SHARE_CAPABILITY);
  const supportsExploreHost = () =>
    props.ready &&
    !!props.server &&
    !!props.port.exploreHost &&
    serverSupportsCapability(props.server, STUDIO_EXPLORE_CAPABILITY);
  const supportsData = () => supportsStudioApps(props);
  const [dataRevisions, setDataRevisions] = createSignal<Readonly<Record<string, number>>>({});
  async function eraseData(agentId: string) {
    const serverId = draft.serverId ?? "";
    const { gameWindow } = props.port;
    const inWindow = gameWindow?.isOpen(agentId) === true;
    try {
      if (inWindow) await gameWindow.close(agentId);
      const cleared = createStudioAppData(props.port.app, { serverId, agentId }, () => undefined).clear();
      setDataRevisions((revisions) => ({ ...revisions, [agentId]: (revisions[agentId] ?? 0) + 1 }));
      await cleared;
      return true;
    } catch {
      actionToast.error(t("app.error.actionFailed"));
      return false;
    } finally {
      if (inWindow) void gameWindow.open(agentId).catch(() => undefined);
    }
  }
  const projectIds = createMemo(() => new Set(props.projects.map((project) => project.id)));
  createEffect(
    () => {
      if (!props.ready || props.server?.id !== draft.serverId) return [];
      const available = projectIds();
      return draft.state.tabs.filter((id) => id !== null && !available.has(id));
    },
    (missing) => {
      if (missing.length) draft.closeTabs(missing);
    },
  );
  const selected = createMemo(() => {
    const id = draft.state.projectId;
    return id && projectIds().has(id) ? id : null;
  });
  const tabs = createMemo(() => {
    const open = draft.state.tabs.filter((id) => id === null || projectIds().has(id));
    if (selected() === null && !draft.state.exploreOpen && !open.includes(null)) open.push(null);
    return open;
  });
  const projects = createMemo(() => newestFirst(props.projects));
  const answers = createStudioAnswers(
    untrack(() => props.port.app),
    () => (supportsData() ? selected() : null),
  );
  const canChange = () => answers.canChange(selected());
  const recent = createMemo<readonly string[]>((before = []) => {
    const id = selected();
    const kept = before.filter((project) => project !== id && tabs().includes(project));
    return id ? [id, ...kept].slice(0, READY_PROJECTS) : kept;
  });
  const panels = createMemo(() => [null, ...[...recent()].sort()]);
  async function rename(id: string, name: string) {
    try {
      await props.port.rename(id, name);
      return true;
    } catch (error) {
      actionToast.error(errorMessage(error, t("app.error.actionFailed")));
      return false;
    }
  }
  async function remove(id: string) {
    try {
      await trackedStudioAction("delete", props.server?.kind, () => props.port.remove(id));
      draft.forgetProject(id);
      draft.files.forget(id, conversationRuntime(props).agent);
      return true;
    } catch (error) {
      actionToast.error(errorMessage(error, t("sidebar.delete.failed")));
      return false;
    }
  }
  const [gamesFound, setGamesFound] = createSignal<Readonly<Record<string, boolean>>>({});
  const [savedExports, setSavedExports] = createSignal<Readonly<Record<string, boolean>>>({});
  const engine = createGameEngineStatus(untrack(() => props.port.engine));
  async function saveApp(id: string) {
    const save = props.port.saveApp;
    if (!save) return;
    const toastId = `studio-save-${id}`;
    toast.loading(t("app.gameStudio.savingApp"), { id: toastId });
    const result = await trackedStudioAction("save_app", props.server?.kind, () => save(id), savedAppProblem).catch(
      (): SaveGameAppResult => ({ kind: "failed", problem: "broken" }),
    );
    if (result.kind === "saved") {
      actionToast.success(t("app.gameStudio.savedApp", { name: result.name }), { id: toastId });
    } else if (result.kind === "empty") actionToast.warning(t("app.gameStudio.saveAppEmpty"), { id: toastId });
    else if (result.kind === "copied") actionToast.warning(t("app.gameStudio.saveAppCopied"), { id: toastId });
    else actionToast.error(t(SAVE_PROBLEM_TEXT[result.problem]), { id: toastId });
  }
  async function exportWeb(id: string) {
    const exportWeb = props.port.exportWeb;
    if (!exportWeb) return;
    const toastId = `studio-export-${id}`;
    toast.loading(t("app.gameStudio.exportingWeb"), { id: toastId });
    const result = await trackedStudioAction(
      "save_app",
      props.server?.kind,
      () => exportWeb(id),
      savedAppProblem,
    ).catch((): SaveGameAppResult => ({ kind: "failed", problem: "broken" }));
    if (result.kind === "saved") {
      setSavedExports((exports) => ({ ...exports, [id]: true }));
      actionToast.success(t("app.gameStudio.exportedWeb", { name: result.name }), { id: toastId });
    } else if (result.kind === "empty") actionToast.warning(t("app.gameStudio.saveAppEmpty"), { id: toastId });
    else if (result.kind === "failed") actionToast.error(t(SAVE_PROBLEM_TEXT[result.problem]), { id: toastId });
    else actionToast.warning(t("app.gameStudio.saveAppCopied"), { id: toastId });
  }
  async function openExport(id: string) {
    try {
      await props.port.openExport?.(id);
    } catch (error) {
      actionToast.error(errorMessage(error, t("app.error.actionFailed")));
    }
  }
  async function share(kind: StudioShareInput["kind"], agentId: string) {
    const input = { kind, agentId };
    const result = await trackedShare(input, props.server?.kind, () => props.port.share(input));
    if (kind === "stop" && result.kind === "private") setExploreRefresh((count) => count + 1);
    return result;
  }
  async function exploreHost(input: StudioExploreHostInput) {
    const host = props.port.exploreHost;
    if (!host) return { kind: "unavailable" as const };
    const result = await trackedExploreHost(input, props.server?.kind, () => host(input));
    if (
      (input.kind === "publish" && result.kind === "published") ||
      (input.kind === "unpublish" && result.kind === "unlisted")
    ) {
      setExploreRefresh((count) => count + 1);
    }
    return result;
  }
  const captureCover = createMemo(() =>
    createStudioCoverCapture(props.port.capture, selected, {
      play: draft.playProject,
      hide: draft.hideProject,
      inWindow: (id) => props.port.gameWindow?.isOpen(id) === true,
    }),
  );
  async function remix(agentId: string, allow: boolean | null) {
    const result = await props.port.app({ kind: "remix", agentId, allow });
    return result.kind === "remix" ? result.allowed : null;
  }
  function readyRemixModel() {
    const selection: StudioModelChoice | null =
      draft.state.model ?? resolveStudioModel(props.preference, props.models, props.status, props.development);
    const option =
      selection && findModelOption(props.models, props.status.providers, selection.provider, selection.model);
    if (!selection || !option) return undefined;
    return {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      ...(selection.fastMode && option.fastServiceTier
        ? {
            fastMode: true as const,
            ...(selection.ultrafast && option.ultrafastServiceTier ? { ultrafast: true as const } : {}),
          }
        : {}),
    };
  }
  async function remixExploreApp(app: StudioExploreApp): Promise<boolean> {
    if (draft.state.sending || !mounted() || props.draft.serverId !== draft.serverId) return false;
    if (!supportsData()) {
      actionToast.warning(t("app.gameStudio.exploreRemixUnavailable"));
      return false;
    }
    const model = readyRemixModel();
    if (!props.ready || !model) {
      if (!props.ready || stillStarting(props.status)) actionToast.warning(t("app.gameStudio.starting"));
      else {
        const connect = props.onConnect;
        actionToast.error(
          t("app.gameStudio.noModel"),
          connect ? { action: { label: t("server.connection.manage"), onClick: connect } } : undefined,
        );
      }
      return false;
    }
    const usedNames = [...props.agentNames, ...props.projects.map((project) => project.name)];
    const { avatarSeed, avatarHue } = createFirstAgentDraft();
    const input = draft.begin(
      {
        ...model,
        initialMessage: app.url,
        quietStart: true,
        name: gameTitle(app.title || t("app.gameStudio.myGame"), usedNames),
        avatarSeed,
        avatarHue,
        description: GAME_STUDIO_PROMPT,
        firstRequest: true,
      },
      "copy",
    );
    let agent: ClientAgentSummary | undefined;
    let creationError: unknown;
    const result = await trackedStudioAction(
      "explore_remix",
      props.server?.kind,
      async (): Promise<StudioAppResult> => {
        agent = await props.create(input).catch((error: unknown) => {
          creationError = error;
          throw error;
        });
        return props.port.app({ kind: "copy", agentId: agent.id, url: app.url });
      },
      copyProblem,
      app.category,
    ).catch((): StudioAppResult => ({ kind: "not-copied", problem: "failed" }));
    if (agent && result.kind === "copied") {
      const name = gameTitle(result.name || app.title, usedNames);
      const { id } = agent;
      if (mounted() && props.ready && props.draft.serverId === draft.serverId) props.onCreated(agent);
      draft.finish(id);
      await props.port.rename(id, name).catch(() => undefined);
      return true;
    }
    if (agent) draft.discard();
    else draft.finish(undefined);
    if (agent) await props.port.remove(agent.id).catch(() => undefined);
    if (mounted()) {
      const problem = t(COPY_PROBLEM_TEXT[result.kind === "not-copied" ? result.problem : "failed"]);
      actionToast.error(agent ? problem : errorMessage(creationError, problem));
    }
    return false;
  }
  const openSite = (url: string) => {
    void conversationRuntime(props)
      .openUrl(url)
      .catch(() => actionToast.error(t("app.error.actionFailed")));
  };
  const renderExplore = () => {
    const list = props.port.exploreList;
    if (!list) return null;
    return (
      <GameStudioExplorePanel
        active={draft.state.exploreOpen}
        refreshVersion={exploreRefresh()}
        canRemix={supportsData()}
        allowLocalSites={import.meta.env.DEV}
        list={list}
        recordRemix={props.port.exploreRecordRemix}
        onOpen={() => trackExploreView("explore_open", props.server?.kind)}
        onPlay={(app) => trackExploreView("explore_play", props.server?.kind, app.category)}
        onRemixApp={remixExploreApp}
        onOpenExternal={openSite}
        onNewApp={() => draft.selectProject(null)}
      />
    );
  };
  const historyOpen = () => selected() !== null && historyId() === selected() && supportsHistory();
  const administers = () => serverRoleCanAdminister(props.server);
  const canDelete = () => props.ready && administers();
  const showStarter = () => selected() === null || draft.state.sending;
  const exploreHostAction = () => (supportsExploreHost() && canChange() ? exploreHost : undefined);
  const exploreToggleAction = () => (props.port.exploreList ? draft.setExploreOpen : undefined);
  const exploreRenderer = () => (props.port.exploreList ? renderExplore : undefined);
  const renderProject = (id: string | null) => {
    if (id === null) {
      return (
        <Show when={showStarter()}>
          <NewStudioProject {...props} />
        </Show>
      );
    }
    const active = () => selected() === id;
    return (
      <AppStudioProject
        {...props}
        id={id}
        active={active()}
        downloading={engine().downloading}
        building={engine().building.includes(id)}
        problem={engine().problems[id]}
        historyOpen={active() && historyOpen()}
        onCloseHistory={() => setHistoryId(null)}
        hasGame={gamesFound()[id]}
        dataRevision={dataRevisions()[id] ?? 0}
        onAnswered={() => answers.refresh(id)}
        onGameFound={(found) => setGamesFound((games) => ({ ...games, [id]: found }))}
      />
    );
  };
  const workingKey = createMemo(() =>
    props.projects.map((project) => `${project.id}:${props.states?.[project.id]?.kind ?? ""}`).join(","),
  );
  createEffect(
    () =>
      [
        supportsExploreHost(),
        props.projects[0]?.id ?? "",
        props.server?.id ?? "",
        workingKey(),
        selected() ?? "",
      ] as const,
    ([enabled, firstId]) => {
      refreshSharedStates(firstId || undefined, enabled);
    },
  );
  return (
    <StudioFrame
      projects={projects()}
      selected={selected()}
      states={props.states}
      sharedStates={sharedStates()}
      panels={panels()}
      narrow={narrow()}
      listHidden={listHidden()}
      onListHiddenChange={hideList}
      onSelect={draft.selectProject}
      onOpen={draft.openProject}
      tabs={tabs()}
      sending={draft.state.sending}
      onCloseTabs={draft.closeTabs}
      onMoveTab={draft.moveTab}
      historyOpen={historyOpen()}
      onHistory={supportsHistory() ? () => setHistoryId(selected()) : undefined}
      onShare={supportsShare() && canChange() ? share : undefined}
      onSharedChange={refreshSharedStates}
      onRemix={supportsData() && canChange() ? remix : undefined}
      onExploreHost={exploreHostAction()}
      canSpendCredits={administers()}
      onCaptureCover={captureCover()}
      onOpenSite={openSite}
      exploreOpen={draft.state.exploreOpen}
      onExploreOpenChange={exploreToggleAction()}
      renderExplore={exploreRenderer()}
      hasGame={gamesFound()[selected() ?? ""] === true}
      onSaveApp={props.ready && props.port.saveApp ? (id) => void saveApp(id) : undefined}
      onExportWeb={props.ready && props.port.exportWeb ? (id) => void exportWeb(id) : undefined}
      onOpenSavedApp={
        props.port.openExport && savedExports()[selected() ?? ""] ? (id) => void openExport(id) : undefined
      }
      onEraseData={supportsData() && canChange() && gamesFound()[selected() ?? ""] ? eraseData : undefined}
      answerCount={supportsData() ? answers.count(selected()) : 0}
      onAnswers={answers.read}
      onClearAnswers={canChange() ? answers.clear : undefined}
      onRename={props.ready ? rename : undefined}
      onDelete={canDelete() ? remove : undefined}
      renderProject={renderProject}
    />
  );
}

type ProjectRequest = Partial<CreateAgentInput> & Pick<CreateAgentInput, "initialMessage">;

function NewStudioProject(props: StudioScreenProps) {
  const { t, errorMessage, locale } = useText();
  const mounted = createScopeGuard();
  const draft = untrack(() => props.draft);
  const [focusRequest, setFocusRequest] = createSignal(1);
  const focus = () => setFocusRequest((request) => request + 1);
  const files = draft.files.controls(
    null,
    untrack(() => conversationRuntime(props).agent),
  );
  const selected = createMemo<StudioModelChoice | null>(
    () => draft.state.model ?? resolveStudioModel(props.preference, props.models, props.status, props.development),
  );
  const picker = createMemo<ComponentProps<typeof GameStudio>["modelPicker"]>(() => {
    const selection = selected();
    if (!selection) return undefined;
    const { provider, model } = selection;
    const option = findModelOption(props.models, props.status.providers, provider, model);
    return {
      provider,
      value: model,
      modelOptions: props.models,
      agentStatus: props.status,
      customProviders: props.customProviders,
      reasoningEffort: selection.reasoningEffort ?? option?.defaultReasoningEffort,
      onReasoningEffortChange: (reasoningEffort) => draft.selectModel({ ...selection, reasoningEffort }),
      fastMode: selection.fastMode,
      ultrafast: selection.ultrafast,
      onFastModeChange: (fastMode, ultrafast) => draft.selectModel({ ...selection, fastMode, ultrafast }),
      onChange: (nextModel, nextProvider, _account, reasoningEffort) =>
        draft.selectModel({
          ...(nextProvider === provider ? selection : {}),
          provider: nextProvider,
          model: nextModel,
          reasoningEffort,
        }),
    };
  });

  function readyModel() {
    const model = selected();
    const option = model && findModelOption(props.models, props.status.providers, model.provider, model.model);
    if (!model || !option) return;
    return {
      provider: model.provider,
      model: model.model,
      ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
      ...(model.fastMode && option.fastServiceTier
        ? {
            fastMode: true as const,
            ...(model.ultrafast && option.ultrafastServiceTier ? { ultrafast: true as const } : {}),
          }
        : {}),
    };
  }

  async function send(text: string) {
    const attachmentDraftIds = files.attached.map((file) => file.id);
    const idea = text.trim() || (attachmentDraftIds.length ? t("app.gameStudio.fileIdea") : "");
    if (
      !idea ||
      draft.state.sending ||
      draft.files.adding(null) ||
      !mounted() ||
      props.draft.serverId !== draft.serverId
    )
      return;
    if (idea.length > INPUT_LIMITS.messageText) {
      actionToast.error(t("error.agent.messageTooLong"));
      return;
    }
    const model = readyModel();
    if (!props.ready || !model) {
      if (!props.ready || stillStarting(props.status)) actionToast.warning(t("app.gameStudio.starting"));
      else {
        const connect = props.onConnect;
        actionToast.error(
          t("app.gameStudio.noModel"),
          connect ? { action: { label: t("server.connection.manage"), onClick: connect } } : undefined,
        );
      }
      return;
    }
    const link = attachmentDraftIds.length ? null : copyLink(idea);
    if (link) {
      await copyApp(link, model);
      return;
    }
    await create(t("app.gameStudio.myGame"), {
      ...model,
      initialMessage: idea,
      ...(attachmentDraftIds.length ? { attachmentDraftIds } : {}),
    });
  }

  const copyLink = (text: string) => (supportsStudioApps(props) ? sharedAppLink(text, import.meta.env.DEV) : null);

  async function copyApp(url: string, model: Partial<CreateAgentInput>) {
    const input = begin(t("app.gameStudio.myGame"), { ...model, initialMessage: url, quietStart: true });
    let agent: ClientAgentSummary | undefined;
    let creationError: unknown;
    const result = await trackedStudioAction(
      "copy",
      props.server?.kind,
      async (): Promise<StudioAppResult> => {
        agent = await props.create(input).catch((error: unknown) => {
          creationError = error;
          throw error;
        });
        return props.port.app({ kind: "copy", agentId: agent.id, url });
      },
      copyProblem,
    ).catch((): StudioAppResult => ({ kind: "not-copied", problem: "failed" }));
    if (agent && result.kind === "copied") {
      const name = gameTitle(result.name, usedNames());
      const { id } = agent;
      if (mounted() && props.ready && props.draft.serverId === draft.serverId) props.onCreated(agent);
      draft.finish(id);
      await props.port.rename(id, name).catch(() => undefined);
      return;
    }
    if (agent) draft.discard();
    else draft.finish(undefined);
    if (agent) await props.port.remove(agent.id).catch(() => undefined);
    if (!mounted()) return;
    const problem = t(COPY_PROBLEM_TEXT[result.kind === "not-copied" ? result.problem : "failed"]);
    actionToast.error(agent ? problem : errorMessage(creationError, problem));
    focus();
  }

  async function openStarter(app: StudioStarterApp) {
    if (draft.state.sending || !mounted() || props.draft.serverId !== draft.serverId) return;
    if (!props.ready) {
      actionToast.warning(t("app.gameStudio.starting"));
      return;
    }
    const name = t(STARTERS[app].name);
    await create(name, {
      ...readyModel(),
      initialMessage: name,
      starter: { app, language: locale() },
    });
  }

  const usedNames = () => [...props.agentNames, ...props.projects.map((project) => project.name)];

  function begin(title: string, request: ProjectRequest) {
    const { avatarSeed, avatarHue } = createFirstAgentDraft();
    return draft.begin(
      {
        ...request,
        name: gameTitle(title, usedNames()),
        avatarSeed,
        avatarHue,
        description: GAME_STUDIO_PROMPT,
        firstRequest: true,
      },
      "idea",
    );
  }

  async function create(title: string, request: ProjectRequest) {
    const input = begin(title, request);
    let createdId: string | undefined;
    try {
      const agent = await trackedStudioAction("create", props.server?.kind, () => props.create(input));
      createdId = agent.id;
      if (mounted() && props.ready && props.draft.serverId === draft.serverId) {
        props.onCreated(agent);
      }
    } catch (error) {
      if (mounted()) {
        actionToast.error(
          createdId ? t("webClient.agent.refreshFailed") : errorMessage(error, t("app.gameStudio.failed")),
        );
        focus();
      }
    } finally {
      draft.finish(createdId);
    }
  }

  const microphone = createStudioVoice(
    draft.serverId ?? "",
    untrack(() => props.runtime),
    {
      seatKey: "game-studio",
      draft: () => draft.state.typed,
      setDraft: draft.change,
      send: (text) => void send(text),
      focus,
    },
    () => draft.state.sending,
  );
  return (
    <GameStudio
      projectCount={props.projects.length}
      idea={draft.state.typed}
      files={files}
      focusRequest={focusRequest()}
      sending={draft.state.sending}
      sendShortcut={deviceSendShortcut()}
      modelPicker={picker()}
      voice={microphone}
      onDraftChange={draft.change}
      onOpenStarter={(app) => void openStarter(app)}
      onSend={() => void send(draft.state.typed)}
      copying={supportsStudioApps(props) ? copyLink(draft.state.typed) !== null : undefined}
    />
  );
}
