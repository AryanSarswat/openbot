import { type DynamicRecord, isDynamicRecord } from "@openbot/contracts/runtime-values";

export const DRAG_TOOL = "drag";

const BROWSER_CLASS_UNKNOWN_TO_DRIVER = /^(?!Chrome_WidgetWin_|CefBrowser).+_WidgetWin_\d+$/u;

const SHARED_ARGUMENTS: ReadonlySet<string> = new Set([
  "pid",
  "window_id",
  "target",
  "session",
  "scope",
  "from_zoom",
  "delivery_mode",
  "ui_tree_revision",
]);

const POSTED_PRESS =
  /Posted drag to pid (\d+) from window-pixel (\([^)]*\)) → \2, screen (\([^)]*\)) → \3 in 0ms \/ 1 steps\./gu;
const DRIVER_DRAG_HINT = "The drag was posted but no drop was confirmed.";
const CLICK_HINT =
  "The click was sent but nothing confirmed it. Read what changed before clicking again; a repeat can toggle or double-fire.";
const STEP_LINE = /^(\d+)\. /u;
const DRAG_STEP_LABEL = /^(\d+\. )drag /u;

export function isBrowserUnknownToDriver(windowClass: string | null): boolean {
  return windowClass !== null && BROWSER_CLASS_UNKNOWN_TO_DRIVER.test(windowClass);
}

export function pressAtPoint(args: DynamicRecord): DynamicRecord | null {
  const { x, y, button = "left", count = 1, modifier = [], ...rest } = args;
  if (typeof x !== "number" || typeof y !== "number" || button !== "left" || count !== 1) return null;
  if (!Array.isArray(modifier) || modifier.length > 0) return null;
  if ((rest.scope ?? "window") !== "window" || (rest.delivery_mode ?? "background") !== "background") return null;
  if (Object.keys(rest).some((key) => !SHARED_ARGUMENTS.has(key))) return null;
  return { ...rest, from_x: x, from_y: y, to_x: x, to_y: y, duration_ms: 0, steps: 1 };
}

export function describedAsClick(answer: DynamicRecord, clickedSteps: ReadonlySet<number>): DynamicRecord {
  const { result } = answer;
  if (!isDynamicRecord(result)) return answer;
  const { content, structuredContent } = result;
  const batch = isDynamicRecord(structuredContent) && Array.isArray(structuredContent.steps);
  const describe = (text: string) => (batch ? stepLinesAsClick(text, clickedSteps) : textAsClick(text));
  return {
    ...answer,
    result: {
      ...result,
      ...(Array.isArray(content) ? { content: content.map((item) => contentAsClick(item, describe)) } : {}),
      ...(isDynamicRecord(structuredContent)
        ? { structuredContent: reportAsClick(structuredContent, clickedSteps) }
        : {}),
    },
  };
}

function contentAsClick<T>(item: T, describe: (text: string) => string): T | DynamicRecord {
  return isDynamicRecord(item) && typeof item.text === "string" ? { ...item, text: describe(item.text) } : item;
}

function stepLinesAsClick(text: string, clickedSteps: ReadonlySet<number>): string {
  let clicked = false;
  return text
    .split("\n")
    .map((line) => {
      const step = STEP_LINE.exec(line)?.[1];
      if (step !== undefined) clicked = clickedSteps.has(Number(step) - 1);
      return clicked ? textAsClick(line.replace(DRAG_STEP_LABEL, "$1click ")) : line;
    })
    .join("\n");
}

function reportAsClick(report: DynamicRecord, clickedSteps: ReadonlySet<number>): DynamicRecord {
  if (!Array.isArray(report.steps)) return fieldsAsClick(report);
  const steps = report.steps.map((step) =>
    isDynamicRecord(step) && typeof step.index === "number" && clickedSteps.has(step.index)
      ? { ...fieldsAsClick(step), tool: "click" }
      : step,
  );
  return { ...report, steps };
}

function fieldsAsClick(fields: DynamicRecord): DynamicRecord {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => {
      if (typeof value !== "string") return [key, value];
      return [key, value.startsWith(DRIVER_DRAG_HINT) ? CLICK_HINT : textAsClick(value)];
    }),
  );
}

function textAsClick(text: string): string {
  return text
    .replace(POSTED_PRESS, "Posted click to pid $1 at window-pixel $2, screen $3 (background, no foreground swap).")
    .replaceAll("the drag starts on the window's", "the click is on the window's")
    .replaceAll("Re-issue the same drag with", "Send the same click with");
}
