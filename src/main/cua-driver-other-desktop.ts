import { type DynamicRecord, isDynamicRecord } from "@openbot/contracts/runtime-values";

export interface TargetWindow {
  pid: number;
  windowId: number;
}

const POINT_TOOLS: ReadonlySet<string> = new Set(["click", "double_click", "right_click"]);
const KEY_STEP_NAMES =
  "press key keypress return enter tab escape esc space backspace up down left right home end pageup pagedown".split(
    " ",
  );
const GLOBAL_INPUT_TOOLS: ReadonlySet<string> = new Set(["drag", "press_key", "hotkey", ...KEY_STEP_NAMES]);

export const OTHER_DESKTOP_REFUSAL =
  "OpenBot sent nothing: the target window is on another desktop (Space), so this input could go to a different app. Call bring_to_front once with the same pid and window_id, then call list_windows with that pid. Send the input again only when on_current_space is true for the window. If it stays false, stop and ask the user in one plain sentence to open the desktop with this window. Do not use scope desktop to go around this. When this was run_steps, no step ran.";

export function usesDesktopScope(args: DynamicRecord): boolean {
  const target = isDynamicRecord(args.target) ? args.target : null;
  return args.scope === "desktop" || args.coordinate_frame === "desktop" || target?.kind === "desktop";
}

export function goesToVisibleDesktop(tool: string, args: DynamicRecord): boolean {
  if (args.delivery_mode !== "foreground" || usesDesktopScope(args)) return false;
  if (GLOBAL_INPUT_TOOLS.has(tool)) return true;
  const holdsModifier = Array.isArray(args.modifier) && args.modifier.length > 0;
  return POINT_TOOLS.has(tool) && (typeof args.x === "number" || holdsModifier);
}

export function isOnAnotherDesktop(windowList: unknown, { pid, windowId }: TargetWindow): boolean {
  const structured = isDynamicRecord(windowList) ? windowList.structuredContent : null;
  if (!isDynamicRecord(structured) || !Array.isArray(structured.windows)) return false;
  return structured.windows.some(
    (window) =>
      isDynamicRecord(window) &&
      window.pid === pid &&
      window.window_id === windowId &&
      window.on_current_space === false,
  );
}
