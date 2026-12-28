import { containsSecret } from "@openbot/logging";
import { Deferred, Effect } from "effect";
import { navigationKey } from "./screen-assistant-local";
import { type AssistantAction, type AssistantPlan, plainClick } from "./screen-assistant-plan";

export type ActionPlan = AssistantPlan & Required<Pick<AssistantPlan, "actions">>;

export interface ActionItem {
  plan: ActionPlan;
  from: number;
  to: number;
}

function isActionPlan(plan: AssistantPlan | null): plan is ActionPlan {
  return (
    !!plan?.actions?.length &&
    !plan.edits &&
    !plan.repeat &&
    !plan.check &&
    (plan.mode === "done" || plan.mode === "continue")
  );
}

export function safeEarlyAction(action: AssistantAction): boolean {
  switch (action.kind) {
    case "click":
      return plainClick(action);
    case "scroll":
      return true;
    case "drag":
      return !action.modifier;
    case "type":
      return !action.text.includes("\n") && !containsSecret(action.text);
    case "key":
      return navigationKey(action) || (!action.modifiers && (action.name === "escape" || action.name === "space"));
    default:
      return false;
  }
}

export class EarlyActions {
  #plan: ActionPlan | null = null;
  #sentActions: readonly AssistantAction[] = [];
  #sent = 0;
  #started = false;
  #closed = false;
  #aborted = false;
  #changed = Deferred.makeUnsafe<void>();

  get sent(): number {
    return this.#sent;
  }

  get started(): boolean {
    return this.#started;
  }

  get closed(): boolean {
    return this.#closed;
  }

  offer(plan: AssistantPlan | null): void {
    if (this.#closed || this.#aborted || !isActionPlan(plan)) return;
    this.#plan = plan;
    this.#wake();
  }

  abort(): void {
    this.#aborted = true;
    this.#wake();
  }

  close(): void {
    this.#closed = true;
    this.#wake();
  }

  begin({ plan, to }: ActionItem): void {
    this.#started = true;
    this.#sentActions = plan.actions.slice(0, to);
  }

  finish({ to }: ActionItem): void {
    this.#sent = to;
  }

  continues(plan: AssistantPlan | null): plan is ActionPlan {
    return (
      isActionPlan(plan) &&
      JSON.stringify(plan.actions.slice(0, this.#sentActions.length)) === JSON.stringify(this.#sentActions)
    );
  }

  readonly next = Effect.fn("EarlyActions.next")(function* (this: EarlyActions) {
    while (!this.#closed && !this.#aborted) {
      const changed = this.#changed;
      const plan = this.#plan;
      if (plan && plan.actions.length > this.#sent) {
        if (!this.continues(plan)) return null;
        const from = this.#sent;
        const nextAction = plan.actions[from];
        if (!nextAction || !safeEarlyAction(nextAction)) {
          this.#aborted = true;
          return null;
        }
        return { plan, from, to: from + 1 } satisfies ActionItem;
      }
      yield* Deferred.await(changed);
    }
    return null;
  });

  #wake(): void {
    const changed = this.#changed;
    this.#changed = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(changed, Effect.void);
  }
}
