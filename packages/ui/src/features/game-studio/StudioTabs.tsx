import { AppTile, Button, Globe2, Plus } from "@openbot/ui";
import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { useText } from "../../text";
import type { StudioListProject } from "./StudioProjectList";

export type StudioTab = "new" | "explore" | "project";

function StudioTabButton(props: { label: string; current: boolean; onSelect: () => void; children: JSX.Element }) {
  const current = () => (props.current ? "page" : undefined);
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      class="studio-tab"
      title={props.label}
      aria-current={current()}
      onClick={() => props.onSelect()}
    >
      {props.children}
      <span class="studio-tab-name" dir="auto">
        {props.label}
      </span>
    </Button>
  );
}

export function StudioTabs(props: {
  current: StudioTab | undefined;
  project: StudioListProject | undefined;
  onNew: () => void;
  onExplore?: (() => void) | undefined;
  onProject: (id: string) => void;
}) {
  const { t } = useText();
  return (
    <nav class="studio-tabs" aria-label={t("app.rail.gameStudio")}>
      <StudioTabButton
        label={t("app.gameStudio.newProject")}
        current={props.current === "new"}
        onSelect={() => props.onNew()}
      >
        <Plus aria-hidden="true" />
      </StudioTabButton>
      <Show when={props.onExplore}>
        <StudioTabButton
          label={t("app.gameStudio.explore")}
          current={props.current === "explore"}
          onSelect={() => props.onExplore?.()}
        >
          <Globe2 aria-hidden="true" />
        </StudioTabButton>
      </Show>
      <Show when={props.project}>
        {(project) => (
          <StudioTabButton
            label={project().name}
            current={props.current === "project"}
            onSelect={() => props.onProject(project().id)}
          >
            <AppTile aria-hidden="true" />
          </StudioTabButton>
        )}
      </Show>
    </nav>
  );
}
