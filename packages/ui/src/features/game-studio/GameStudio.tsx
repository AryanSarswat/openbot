import type { StudioStarterApp } from "@openbot/contracts/game-studio";
import {
  Badge,
  Button,
  buttonVariants,
  Download,
  DropdownMenu,
  Ellipsis,
  Eraser,
  ExternalLink,
  Globe2,
  History,
  IconButton,
  LabelTooltip,
  LabelTooltipTrigger,
  ListChecks,
  PanelLeft,
  PanelRight,
  Pencil,
  Plus,
  Share2,
  Trash2,
} from "@openbot/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, Show } from "solid-js";
import controller from "../../assets/game-studio/controller.webp";
import { useText } from "../../text";
import type { AgentDockChatVoice } from "../agent-dock/AgentDockChat";
import type { SendShortcut } from "../conversation/send-shortcut";
import { PageHeader } from "../window/PageHeader";
import { GameActionsSlot } from "./game-actions-slot";
import {
  type CaptureStudioCover,
  type ExploreShareHost,
  type RemixGame,
  type ShareGame,
  ShareGameDialog,
} from "./ShareGameDialog";
import { StudioAnswersDialog } from "./StudioAnswersDialog";
import { StudioComposer, type StudioModelPicker } from "./StudioComposer";
import { createStudioDrop, hasStudioFiles, type StudioFileControls } from "./StudioFiles";
import {
  DeleteProjectDialog,
  EraseDataDialog,
  RenameProjectDialog,
  type StudioProjectActions,
} from "./StudioProjectDialogs";
import {
  STUDIO_LIST_ID,
  type StudioListProject,
  type StudioListProps,
  StudioProjectList,
  type StudioSharedProjectState,
  sharedSiteHint,
  sharedSiteState,
} from "./StudioProjectList";
import { StudioStarters } from "./StudioStarters";
import { EXAMPLE_IDEAS } from "./starters";

const SHARE_LABELS = {
  live: "app.gameStudio.shareLive",
  edits: "app.gameStudio.shareUpdate",
  paused: "settings.hostedSites.paused",
} as const;

export type { CaptureStudioCover, ExploreShareHost } from "./ShareGameDialog";
export type { StudioSharedProjectState } from "./StudioProjectList";

export function StudioFrame(
  props: StudioListProps &
    StudioProjectActions & {
      panels: readonly (string | null)[];
      narrow: boolean;
      listHidden: boolean;
      onListHiddenChange: (hidden: boolean) => void;
      previewOpen: boolean;
      onTogglePreview: () => void;
      historyOpen: boolean;
      onHistory?: (() => void) | undefined;
      onShare?: ShareGame | undefined;
      onSharedChange?: (() => void) | undefined;
      onRemix?: RemixGame | undefined;
      onExploreHost?: ExploreShareHost | undefined;
      canSpendCredits: boolean;
      onCaptureCover?: CaptureStudioCover | undefined;
      exploreOpen?: boolean | undefined;
      onExploreOpenChange?: ((open: boolean) => void) | undefined;
      renderExplore?: (() => JSX.Element) | undefined;
      hasGame: boolean;
      onSaveApp?: ((id: string) => void) | undefined;
      onExportWeb?: ((id: string) => void) | undefined;
      onOpenSavedApp?: ((id: string) => void) | undefined;
      renderProject: (id: string | null) => JSX.Element;
    },
) {
  const { t, format } = useText();
  const [narrowList, setNarrowList] = createSignal(false);
  const [exploreMounted, setExploreMounted] = createSignal(false);
  const hasExplore = () => Boolean(props.renderExplore && props.onExploreOpenChange);
  const exploreActive = () => Boolean(props.exploreOpen && hasExplore());
  const hasList = () => props.projects.length > 0;
  const listShown = () => hasList() && (props.narrow ? narrowList() : !props.listHidden);
  const listOnly = () => props.narrow && listShown();
  const listExpanded = () => (listShown() ? "true" : "false");
  const listLabel = () => t(listShown() ? "app.gameStudio.hideList" : "app.gameStudio.showList");
  const showsProject = () => !exploreActive() && props.selected !== null && !listOnly();
  createEffect(exploreActive, (active) => {
    if (active) setExploreMounted(true);
  });
  const toggleList = () => {
    if (props.narrow) setNarrowList(!narrowList());
    else props.onListHiddenChange(!props.listHidden);
  };
  const openExplore = () => {
    setNarrowList(false);
    props.onExploreOpenChange?.(true);
  };
  const select = (id: string | null) => {
    setNarrowList(false);
    props.onExploreOpenChange?.(false);
    props.onSelect(id);
  };
  const exploreHandler = () => (hasExplore() ? openExplore : undefined);
  const previewExpanded = () => (props.previewOpen ? "true" : "false");
  const previewLabel = () => t(props.previewOpen ? "app.gameStudio.hidePreview" : "app.gameStudio.showPreview");
  const newLabel = () => t("app.gameStudio.newProject");
  const menuLabel = () => t("chat.actions.more");
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [gameActions, setGameActions] = createSignal<HTMLElement>();
  const [sharing, setSharing] = createSignal<StudioListProject>();
  const [renaming, setRenaming] = createSignal<StudioListProject>();
  const [deleting, setDeleting] = createSignal<StudioListProject>();
  const [erasing, setErasing] = createSignal<StudioListProject>();
  const [answering, setAnswering] = createSignal<StudioListProject>();
  const answersLabel = () => t("app.gameStudio.answersCount", { count: props.answerCount ?? 0 });
  const find = (id: string | null) => props.projects.find((project) => project.id === id);
  const rename = () => (props.onRename ? (id: string) => setRenaming(find(id)) : undefined);
  const remove = () => (props.onDelete ? (id: string) => setDeleting(find(id)) : undefined);
  const canOpenHistory = () => !!props.onHistory && !props.historyOpen;
  const selectedProject = () => find(props.selected);
  const selectedShared = (): StudioSharedProjectState | undefined =>
    props.selected ? props.sharedStates?.[props.selected] : undefined;
  const canShareNow = () => !!props.onShare && props.hasGame && !props.historyOpen;
  const shareButtonTooltip = () => {
    const shared = selectedShared();
    return t(shared ? sharedSiteHint(shared) : "app.gameStudio.share");
  };
  const shareButtonLabel = () => {
    const shared = selectedShared();
    if (!shared) return t("settings.profile.share.action");
    return t(SHARE_LABELS[sharedSiteState(shared)]);
  };
  const pageName = () => {
    if (listOnly()) return t("app.gameStudio.projects");
    if (exploreActive()) return t("app.gameStudio.explore");
    return selectedProject()?.name ?? newLabel();
  };
  const hasGameActions = () =>
    canOpenHistory() ||
    (!!props.onShare && !canShareNow()) ||
    !!props.onSaveApp ||
    !!props.onExportWeb ||
    !!props.onOpenSavedApp ||
    !!props.onEraseData;
  const hasProjectActions = () => !!rename() || !!remove();
  const slot = (id: string | null) =>
    !exploreActive() && id !== null && props.selected === id && !props.historyOpen ? gameActions() : undefined;
  return (
    <main class="studio-page" data-list={listShown() ? "" : undefined}>
      <PageHeader title={t("app.rail.gameStudio")} hideTitle frame="window" class="studio-header">
        <Show when={hasList()}>
          <div class="studio-list-controls">
            <IconButton
              type="button"
              class="studio-list-toggle"
              variant="ghost"
              label={listLabel()}
              aria-expanded={listExpanded()}
              aria-controls={STUDIO_LIST_ID}
              onClick={toggleList}
            >
              <PanelLeft aria-hidden="true" />
            </IconButton>
            <Show when={!listShown() && (props.selected !== null || exploreActive())}>
              <IconButton type="button" variant="ghost" label={newLabel()} onClick={() => select(null)}>
                <Plus aria-hidden="true" />
              </IconButton>
            </Show>
            <Show when={hasExplore() && !listShown() && !exploreActive()}>
              <Button type="button" variant="ghost" size="sm" class="studio-header-explore" onClick={openExplore}>
                <Globe2 aria-hidden="true" />
                <span>{t("app.gameStudio.explore")}</span>
              </Button>
            </Show>
          </div>
          <span class="studio-page-name" dir="auto">
            {pageName()}
          </span>
        </Show>
        <Show when={!hasList() && hasExplore()}>
          <div class="studio-list-controls">
            <Show
              when={exploreActive()}
              fallback={
                <Button type="button" variant="ghost" size="sm" class="studio-header-explore" onClick={openExplore}>
                  <Globe2 aria-hidden="true" />
                  <span>{t("app.gameStudio.explore")}</span>
                </Button>
              }
            >
              <Button
                type="button"
                variant="ghost"
                size="sm"
                class="studio-header-explore"
                onClick={() => select(null)}
              >
                <Plus aria-hidden="true" />
                <span>{newLabel()}</span>
              </Button>
            </Show>
          </div>
          <Show when={exploreActive()}>
            <span class="studio-page-name" dir="auto">
              {t("app.gameStudio.explore")}
            </span>
          </Show>
        </Show>
        <Show when={showsProject()}>
          <div class="studio-project-actions">
            <div ref={setGameActions} class="studio-game-actions" />
            <Show when={props.onAnswers && props.answerCount}>
              <LabelTooltip content={answersLabel()}>
                <LabelTooltipTrigger
                  as={Button}
                  type="button"
                  variant="secondary"
                  size="sm"
                  class="studio-share-button"
                  aria-label={answersLabel()}
                  onClick={() => setAnswering(selectedProject())}
                >
                  <ListChecks aria-hidden="true" />
                  <span>{t("app.gameStudio.answers")}</span>
                  <span class="studio-answer-count">{format.compact(props.answerCount ?? 0)}</span>
                </LabelTooltipTrigger>
              </LabelTooltip>
            </Show>
            <Show when={canShareNow()}>
              <LabelTooltip content={shareButtonTooltip()}>
                <LabelTooltipTrigger
                  as={Button}
                  type="button"
                  variant="secondary"
                  size="sm"
                  class="studio-share-button"
                  aria-label={shareButtonLabel()}
                  onClick={() => setSharing(selectedProject())}
                >
                  <Show when={selectedShared()} fallback={<Share2 aria-hidden="true" />}>
                    {(shared) => (
                      <span class="studio-share-dot" data-state={sharedSiteState(shared())} aria-hidden="true" />
                    )}
                  </Show>
                  <span>{shareButtonLabel()}</span>
                </LabelTooltipTrigger>
              </LabelTooltip>
            </Show>
            <Show when={hasGameActions() || hasProjectActions()}>
              <DropdownMenu.Root placement="bottom-end" gutter={4} modal={false} onOpenChange={setMenuOpen}>
                <LabelTooltip content={menuLabel()} disabled={menuOpen()}>
                  <DropdownMenu.Trigger
                    as={LabelTooltipTrigger}
                    class={buttonVariants({ variant: "ghost", size: "icon-sm", class: "ui-icon-button" })}
                    aria-label={menuLabel()}
                  >
                    <Ellipsis aria-hidden="true" />
                  </DropdownMenu.Trigger>
                </LabelTooltip>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content class="studio-game-menu" aria-label={menuLabel()}>
                    <Show when={canOpenHistory()}>
                      <DropdownMenu.Item onSelectAfterClose={() => props.onHistory?.()}>
                        <History aria-hidden="true" />
                        <span>{t("app.gameStudio.history")}</span>
                      </DropdownMenu.Item>
                    </Show>
                    <Show when={props.onShare && !canShareNow()}>
                      <DropdownMenu.Item onSelectAfterClose={() => setSharing(selectedProject())}>
                        <Share2 aria-hidden="true" />
                        <span>{t("app.gameStudio.share")}</span>
                      </DropdownMenu.Item>
                    </Show>
                    <Show when={props.onSaveApp}>
                      <DropdownMenu.Item
                        onSelectAfterClose={() => {
                          if (props.selected) props.onSaveApp?.(props.selected);
                        }}
                      >
                        <Download aria-hidden="true" />
                        <span>{t("app.gameStudio.saveApp")}</span>
                      </DropdownMenu.Item>
                    </Show>
                    <Show when={props.onExportWeb}>
                      <DropdownMenu.Item
                        onSelectAfterClose={() => {
                          if (props.selected) props.onExportWeb?.(props.selected);
                        }}
                      >
                        <Download aria-hidden="true" />
                        <span>{t("app.gameStudio.exportWeb")}</span>
                      </DropdownMenu.Item>
                    </Show>
                    <Show when={props.onOpenSavedApp}>
                      <DropdownMenu.Item
                        onSelectAfterClose={() => {
                          if (props.selected) props.onOpenSavedApp?.(props.selected);
                        }}
                      >
                        <ExternalLink aria-hidden="true" />
                        <span>{t("common.open")}</span>
                      </DropdownMenu.Item>
                    </Show>
                    <Show when={props.onEraseData}>
                      <DropdownMenu.Item onSelectAfterClose={() => setErasing(selectedProject())}>
                        <Eraser aria-hidden="true" />
                        <span>{t("app.gameStudio.eraseData")}</span>
                      </DropdownMenu.Item>
                    </Show>
                    <Show when={hasGameActions() && hasProjectActions()}>
                      <DropdownMenu.Separator />
                    </Show>
                    <Show when={rename()}>
                      <DropdownMenu.Item onSelectAfterClose={() => setRenaming(selectedProject())}>
                        <Pencil aria-hidden="true" />
                        <span>{t("common.rename")}</span>
                      </DropdownMenu.Item>
                    </Show>
                    <Show when={remove()}>
                      <DropdownMenu.Item
                        class="ui-action-menu-danger"
                        onSelectAfterClose={() => setDeleting(selectedProject())}
                      >
                        <Trash2 aria-hidden="true" />
                        <span>{t("common.delete")}</span>
                      </DropdownMenu.Item>
                    </Show>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            </Show>
            <Show when={!props.historyOpen}>
              <IconButton
                type="button"
                class="studio-preview-toggle"
                variant="ghost"
                label={previewLabel()}
                aria-expanded={previewExpanded()}
                aria-controls={`studio-preview-${props.selected}`}
                onClick={props.onTogglePreview}
              >
                <PanelRight aria-hidden="true" />
              </IconButton>
            </Show>
          </div>
        </Show>
      </PageHeader>
      <Show when={listShown()}>
        <StudioProjectList
          projects={props.projects}
          selected={props.selected}
          states={props.states}
          sharedStates={props.sharedStates}
          exploreOpen={exploreActive()}
          onExplore={exploreHandler()}
          onSelect={select}
          onRename={rename()}
          onDelete={remove()}
        />
      </Show>
      <For each={props.panels}>
        {(id) => (
          <div
            class="studio-panel"
            hidden={exploreActive() || props.selected !== id || listOnly()}
            inert={exploreActive() || props.selected !== id || listOnly()}
          >
            <GameActionsSlot value={() => slot(id)}>{props.renderProject(id)}</GameActionsSlot>
          </div>
        )}
      </For>
      <Show when={exploreMounted() && hasExplore()}>
        <div
          class="studio-panel studio-explore-panel"
          hidden={!exploreActive() || listOnly()}
          inert={!exploreActive() || listOnly()}
        >
          {props.renderExplore?.()}
        </div>
      </Show>
      <Show when={props.onShare && sharing()} keyed>
        {(project) => (
          <ShareGameDialog
            project={project}
            others={props.projects.filter((other) => other.id !== project.id)}
            onShare={async (kind, id) => (await props.onShare?.(kind, id)) ?? { kind: "unavailable" }}
            onSharedChange={props.onSharedChange}
            onRemix={props.onRemix}
            onExploreHost={props.onExploreHost}
            canSpendCredits={props.canSpendCredits}
            onCaptureCover={props.onCaptureCover}
            onClose={() => setSharing(undefined)}
          />
        )}
      </Show>
      <Show when={props.onAnswers && answering()} keyed>
        {(project) => (
          <StudioAnswersDialog
            project={project}
            count={props.answerCount ?? 0}
            onRead={(id, from) =>
              props.onAnswers?.(id, from) ?? Promise.resolve({ answers: [], next: null, total: 0, stale: false })
            }
            onClear={props.onClearAnswers}
            onClose={() => setAnswering(undefined)}
          />
        )}
      </Show>
      <Show when={props.onRename && renaming()} keyed>
        {(project) => (
          <RenameProjectDialog
            project={project}
            onRename={async (id, name) => (await props.onRename?.(id, name)) ?? false}
            onClose={() => setRenaming(undefined)}
          />
        )}
      </Show>
      <Show when={props.onEraseData && erasing()} keyed>
        {(project) => (
          <EraseDataDialog
            project={project}
            onErase={async (id) => (await props.onEraseData?.(id)) ?? false}
            onClose={() => setErasing(undefined)}
          />
        )}
      </Show>
      <Show when={props.onDelete && deleting()} keyed>
        {(project) => (
          <DeleteProjectDialog
            project={project}
            onDelete={async (id) => (await props.onDelete?.(id)) ?? false}
            onClose={() => setDeleting(undefined)}
          />
        )}
      </Show>
    </main>
  );
}

export function GameStudio(props: {
  projectCount: number;
  idea: string;
  files: StudioFileControls;
  focusRequest: number;
  sending: boolean;
  sendShortcut: SendShortcut;
  modelPicker: StudioModelPicker | undefined;
  voice?: AgentDockChatVoice | undefined;
  onDraftChange: (value: string) => void;
  onOpenStarter: (app: StudioStarterApp) => void;
  onSend: () => void;
  copying?: boolean | undefined;
}) {
  const { t } = useText();
  const idle = () => !props.voice || props.voice.phase === "idle";
  const busy = () => props.sending || !idle();
  const [exampleHidden, setExampleHidden] = createSignal(false);
  const example = () => {
    const idea = EXAMPLE_IDEAS[props.projectCount % EXAMPLE_IDEAS.length];
    return idea && !busy() && !exampleHidden() && !hasStudioFiles(props.files) ? t(idea) : null;
  };
  const drop = createStudioDrop(
    () => props.sending,
    (files) => props.files.onAdd(files),
  );
  return (
    <section
      class="studio-body"
      aria-label={t("app.gameStudio.question")}
      onDragOver={drop.onDragOver}
      onDragLeave={drop.onDragLeave}
      onDrop={drop.onDrop}
    >
      <div class="studio-start">
        <img class="studio-hero" src={controller} alt="" draggable={false} />
        <Badge>{t("app.gameStudio.experimental")}</Badge>
        <h1>{t("app.gameStudio.question")}</h1>
        <StudioComposer
          id="game-studio"
          draft={props.idea}
          placeholder={t(props.voice ? "app.gameStudio.placeholder" : "app.gameStudio.typeIdea")}
          suggestion={example()}
          onDismissSuggestion={() => setExampleHidden(true)}
          focusRequest={props.focusRequest}
          sendShortcut={props.sendShortcut}
          modelLocked={busy()}
          sending={props.sending}
          disabled={props.sending}
          files={props.files}
          dropping={drop.dropping()}
          voice={props.voice}
          modelPicker={props.modelPicker}
          onDraftChange={props.onDraftChange}
          onSend={props.onSend}
        />
        <Show when={props.copying !== undefined}>
          <p class="studio-copy-hint" role="status">
            {t(props.copying ? "app.gameStudio.copyReady" : "app.gameStudio.copyHint")}
          </p>
        </Show>
        <h2>{t("app.gameStudio.starters")}</h2>
        <StudioStarters disabled={busy()} onOpen={props.onOpenStarter} />
      </div>
    </section>
  );
}
