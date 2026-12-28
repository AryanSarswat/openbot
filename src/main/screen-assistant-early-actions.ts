import { containsSecret } from "@openbot/logging";
import { Deferred, Effect } from "effect";
import { hasConsequence } from "./screen-assistant-consequence";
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
    !!plan.summary?.trim() &&
    !hasConsequence(plan.summary) &&
    !plan.edits &&
    !plan.repeat &&
    !plan.check &&
    (plan.mode === "done" || plan.mode === "continue")
  );
}

function sameAction(a: AssistantAction | undefined, b: AssistantAction | undefined): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  switch (a.kind) {
    case "click":
      return (
        b.kind === "click" &&
        a.x === b.x &&
        a.y === b.y &&
        a.button === b.button &&
        a.count === b.count &&
        a.modifier === b.modifier
      );
    case "type":
      return b.kind === "type" && a.text === b.text;
    case "key":
      return (
        b.kind === "key" &&
        a.name === b.name &&
        (a.modifiers?.length ?? 0) === (b.modifiers?.length ?? 0) &&
        (a.modifiers ?? []).every((mod, idx) => mod === b.modifiers?.[idx])
      );
    case "scroll":
      return b.kind === "scroll" && a.x === b.x && a.y === b.y && a.direction === b.direction && a.amount === b.amount;
    case "drag":
      return (
        b.kind === "drag" &&
        a.x === b.x &&
        a.y === b.y &&
        a.x2 === b.x2 &&
        a.y2 === b.y2 &&
        a.ms === b.ms &&
        a.modifier === b.modifier
      );
    default:
      return false;
  }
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
      return navigationKey(action) || (!action.modifiers && action.name === "escape");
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
      plan.actions.length >= this.#sentActions.length &&
      this.#sentActions.every((action, idx) => sameAction(action, plan.actions[idx]))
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
