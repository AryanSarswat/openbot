import { type DynamicRecord, isDynamicRecord } from "@openbot/contracts/runtime-values";

export interface TargetWindow {
  pid: number | null;
  windowId: number | null;
  app: string | null;
  title: string | null;
}

export interface VisibleInput {
  window: TargetWindow | null;
  elementToken: unknown;
  typesText: boolean;
  onlyAsRetry: boolean;
}

interface Step {
  tool: string;
  args: DynamicRecord;
}

const FOREGROUND = "foreground";
const BACKGROUND = "background";
const POINT_TOOLS: ReadonlySet<string> = new Set(["click", "double_click", "right_click"]);
const TYPING_TOOLS: ReadonlySet<string> = new Set(["type_text", "type"]);
const KEY_STEP_NAMES =
  "press key keypress return enter tab escape esc space backspace up down left right home end pageup pagedown".split(
    " ",
  );
const KEY_AND_DRAG_TOOLS: ReadonlySet<string> = new Set(["drag", "press_key", "hotkey", ...KEY_STEP_NAMES]);
const READ_STEP = /^(?:get_|list_|zoom)|screenshot/u;

export const KEY_FORWARDER_APPS = ["com.apple.ScreenSharing", "com.apple.iphonesimulator"] as const;

export const OTHER_DESKTOP_REFUSAL =
  "OpenBot sent nothing: the target window is on another desktop (Space), so this input could go to a different app. Call bring_to_front once with the same pid and window_id, then call list_windows with that pid. Send the input again only when on_current_space is true for the window. If it stays false, stop and ask the user in one plain sentence to open the desktop with this window. Do not use scope desktop to go around this. When this was run_steps, no step ran.";

export function visibleInputOf(tool: string, args: DynamicRecord): VisibleInput[] {
  if (deliveryMode(args) !== FOREGROUND || !usesGlobalInput(tool, args)) return [];
  const window = targetWindowIn(args) ?? windowIn(args);
  return [inputOf(tool, args, window && isExact(window) ? window : null, false)];
}

export function visibleInputsOfSteps(args: DynamicRecord, readStep: (raw: unknown) => Step | null): VisibleInput[] {
  const inputs: VisibleInput[] = [];
  let context = windowIn(args);
  for (const raw of Array.isArray(args.steps) ? args.steps : []) {
    if (isDynamicRecord(raw) && isDynamicRecord(raw.wait_for)) context = windowIn(raw.wait_for) ?? context;
    const step = readStep(raw);
    if (!step || READ_STEP.test(step.tool)) continue;
    if (usesDesktopScope(step.args)) break;
    const own = windowIn(step.args);
    const target = targetWindowIn(step.args);
    context = own ?? context ?? target;
    const mode = deliveryMode(step.args) ?? deliveryMode(args);
    const onlyAsRetry = mode === null && isTrue(args.foreground_fallback);
    if ((mode !== FOREGROUND && !onlyAsRetry) || !usesGlobalInput(step.tool, step.args)) continue;
    const window = target ?? context;
    inputs.push(inputOf(step.tool, step.args, own && namesOnlyPid(own) ? null : window, onlyAsRetry));
  }
  return inputs;
}

export function distinctInputs(inputs: readonly VisibleInput[]): VisibleInput[] {
  const byRoute = inputs.map((input) => [JSON.stringify({ ...input, elementToken: null }), input] as const);
  return [...new Map(byRoute).values()];
}

export function windowListArgs({ pid, app }: TargetWindow): DynamicRecord {
  return { ...(pid === null ? {} : { pid }), ...(app === null ? {} : { app }) };
}

export function pidOnAnotherDesktop(windowList: unknown, target: TargetWindow): number | null {
  const listed = windowsIn(windowList).filter(
    (window) =>
      (target.pid === null || window.pid === target.pid) &&
      (target.windowId === null || window.window_id === target.windowId),
  );
  const named = target.app === null ? [] : listed.filter((window) => contains(window.app_name, target.app));
  const candidates = (named.length > 0 ? named : listed).filter(
    (window) => target.title === null || contains(window.title, target.title),
  );
  if (candidates.some((window) => window.is_on_screen === true && window.on_current_space !== false)) return null;
  const hidden = candidates.find((window) => window.on_current_space === false);
  return hidden ? numberIn(hidden.pid) : null;
}

export function windowsIn(windowList: unknown): DynamicRecord[] {
  const structured = isDynamicRecord(windowList) ? windowList.structuredContent : null;
  return isDynamicRecord(structured) && Array.isArray(structured.windows)
    ? structured.windows.filter(isDynamicRecord)
    : [];
}

function inputOf(
  tool: string,
  { element_token: elementToken }: DynamicRecord,
  window: TargetWindow | null,
  onlyAsRetry: boolean,
): VisibleInput {
  return { window, elementToken, typesText: TYPING_TOOLS.has(tool), onlyAsRetry };
}

function usesGlobalInput(tool: string, args: DynamicRecord): boolean {
  if (usesDesktopScope(args)) return false;
  if (KEY_AND_DRAG_TOOLS.has(tool) || TYPING_TOOLS.has(tool)) return true;
  const holdsModifier = Array.isArray(args.modifier) && args.modifier.length > 0;
  return POINT_TOOLS.has(tool) && (numberIn(args.x) !== null || holdsModifier);
}

function usesDesktopScope(args: DynamicRecord): boolean {
  const target = isDynamicRecord(args.target) ? args.target : null;
  return args.scope === "desktop" || args.coordinate_frame === "desktop" || target?.kind === "desktop";
}

function deliveryMode({ delivery_mode: mode }: DynamicRecord): typeof FOREGROUND | typeof BACKGROUND | null {
  const named = typeof mode === "string" ? mode.toLowerCase() : null;
  return named === FOREGROUND || named === BACKGROUND ? named : null;
}

function targetWindowIn({ target }: DynamicRecord): TargetWindow | null {
  return isDynamicRecord(target) ? windowIn(target) : null;
}

function windowIn(args: DynamicRecord): TargetWindow | null {
  const window = {
    pid: numberIn(args.pid),
    windowId: numberIn(args.window_id),
    app: textIn(args.app),
    title: textIn(args.window),
  };
  return Object.values(window).some((field) => field !== null) ? window : null;
}

function isExact({ pid, windowId }: TargetWindow): boolean {
  return pid !== null && windowId !== null;
}

function namesOnlyPid({ pid, windowId, app, title }: TargetWindow): boolean {
  return pid !== null && windowId === null && app === null && title === null;
}

function contains(value: unknown, part: string | null): boolean {
  return typeof value === "string" && part !== null && value.trim().toLowerCase().includes(part.toLowerCase());
}

function textIn(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function numberIn(value: unknown): number | null {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : null;
}

function isTrue(value: unknown): boolean {
  return value === true || value === "true";
}
