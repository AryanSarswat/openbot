import type { AgentProviderId } from "../agent-providers";
import { type AgentModelId, isAgentModel } from "../ipc-agent-identity";
import { integerInRange, isBoundedString, isIdentifier } from "../ipc-bounded-values";
import { type DynamicRecord, isDynamicRecord, isValueArray } from "../runtime-values";
import { isScreenInkMark, isScreenReplyPosition, SCREEN_INK_LIMIT, type ScreenReplyPosition } from "../screen-ink-v1";
import { adminRoute, empty, fields, identifier, type OptionalRouteCodec, string } from "./admin-wire";

export const GLIDE_CAPABILITY = "glide-v1";
export const SCREEN_ASSISTANT_ROUTE = "/v1/screen-assistant/step";
export const SCREEN_ASSISTANT_PREPARE_ROUTE = "/v1/screen-assistant/prepare";
export const SCREEN_ASSISTANT_INK_ROUTE = "/v1/screen-assistant/ink";
export const SCREEN_ASSISTANT_CANCEL_ROUTE = "/v1/screen-assistant/cancel";
export const SCREEN_ASSISTANT_PROMPT_LIMIT = 32_000;
export const SCREEN_ASSISTANT_IMAGE_LIMIT = 740_000;
export const SCREEN_ASSISTANT_REPLY_LIMIT = 20_000;
export const SCREEN_ASSISTANT_EDIT_LIMIT = 12;
export const GLIDE_STATE_MARKER = "\n<<<GLIDE_STATE>>>\n";

export type ScreenAssistantPreparation = {
  model?: AgentModelId;
  fastMode?: boolean;
};

export type ScreenAssistantStep = ScreenAssistantPreparation & {
  prompt: string;
  image?: string;
  taskId?: string;
};

export interface ScreenAssistantAnswer {
  model: string;
  text: string;
}

export interface ScreenAssistantInkEvent {
  type: "screen-assistant-ink";
  requestId: string;
  sequence: number;
  text: string;
}

export interface ScreenReplyPreview {
  reply: string;
  replyPosition?: ScreenReplyPosition;
}

export const SCREEN_ASSISTANT_PROVIDERS = [
  "codex",
  "claude",
  "antigravity",
] as const satisfies readonly AgentProviderId[];

export function isScreenAssistantProvider(provider: string): provider is (typeof SCREEN_ASSISTANT_PROVIDERS)[number] {
  return SCREEN_ASSISTANT_PROVIDERS.some((id) => id === provider);
}

export type ScreenAssistantPreviewEvent =
  | ScreenAssistantInkEvent
  | {
      type: "screen-assistant-reply";
      requestId: string;
      sequence: number;
      preview: ScreenReplyPreview | null;
    };

const answer = fields({ model: identifier, text: string(SCREEN_ASSISTANT_REPLY_LIMIT) });

export const SCREEN_ASSISTANT_CODECS: ReadonlyMap<string, OptionalRouteCodec> = new Map([
  [SCREEN_ASSISTANT_PREPARE_ROUTE, adminRoute(parseScreenAssistantPreparation, empty)],
  [SCREEN_ASSISTANT_INK_ROUTE, adminRoute(parseScreenAssistantInk, answer)],
  [SCREEN_ASSISTANT_ROUTE, adminRoute(parseScreenAssistantRequest, answer)],
  [SCREEN_ASSISTANT_CANCEL_ROUTE, adminRoute(parseScreenAssistantCancel, empty)],
]);

function requestIdentifier(value: DynamicRecord, keys: number): string {
  if (Object.keys(value).length !== keys || !isIdentifier(value.requestId) || !value.requestId.trim())
    throw new Error("Invalid screen assistant request.");
  return value.requestId;
}

export function parseScreenAssistantCancel(value: unknown) {
  if (!isDynamicRecord(value)) throw new Error("Invalid screen assistant request.");
  return { requestId: requestIdentifier(value, 1) };
}

export function parseScreenAssistantRequest(value: unknown) {
  if (!isDynamicRecord(value)) throw new Error("Invalid screen assistant request.");
  return { requestId: requestIdentifier(value, 2), step: parseScreenAssistantStep(value.step) };
}

export function parseScreenAssistantInk(value: unknown) {
  if (!isDynamicRecord(value) || !integerInRange(value.width, 1, 16_384) || !integerInRange(value.height, 1, 16_384))
    throw new Error("Invalid screen assistant drawing request.");
  const { width, height } = value;
  return { requestId: requestIdentifier(value, 4), width, height, step: parseScreenAssistantStep(value.step) };
}

const EDIT_MODES = new Set<unknown>(["done", "continue", "follow"]);

function isEditsRecord(value: DynamicRecord): boolean {
  const { mode, summary, edits } = value;
  return (
    Object.keys(value).length === 3 &&
    EDIT_MODES.has(mode) &&
    isBoundedString(summary, 300) &&
    !!summary.trim() &&
    isDynamicRecord(edits) &&
    Object.keys(edits).length === 2 &&
    isDynamicRecord(edits.tools) &&
    isValueArray(edits.items) &&
    edits.items.length > 0 &&
    edits.items.length <= SCREEN_ASSISTANT_EDIT_LIMIT
  );
}

export function screenAssistantEditsText(answer: string): string {
  let data: unknown;
  try {
    data = JSON.parse(answer);
    if (!isDynamicRecord(data)) return "";
    const { mode, summary, edits } = data;
    const text = JSON.stringify({ mode, summary, edits });
    return text.length <= SCREEN_ASSISTANT_REPLY_LIMIT && isDrawingText(text) ? text : "";
  } catch {
    return "";
  }
}

export const SCREEN_ASSISTANT_ACTION_LIMIT = 12;
const ACTION_MODES = new Set<unknown>(["done", "continue"]);
const SCROLL_DIRECTIONS = new Set<unknown>(["up", "down", "left", "right"]);

const finiteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const actionCoord = (value: unknown) => finiteNumber(value) && value >= 0 && value <= 16_384;

function isStreamedAction(value: unknown): boolean {
  if (isValueArray(value)) {
    const [kind, a, b, c, d] = value;
    switch (kind) {
      case "click":
        return value.length >= 3 && value.length <= 6 && actionCoord(a) && actionCoord(b);
      case "scroll":
        return (
          value.length >= 4 &&
          value.length <= 5 &&
          actionCoord(a) &&
          actionCoord(b) &&
          SCROLL_DIRECTIONS.has(c) &&
          (d === undefined || finiteNumber(d))
        );
      case "drag":
        return (
          value.length >= 5 && value.length <= 6 && actionCoord(a) && actionCoord(b) && actionCoord(c) && actionCoord(d)
        );
      case "key":
        return value.length >= 2 && value.length <= 3 && isBoundedString(a, 32);
      case "type":
        return value.length === 2 && isBoundedString(a, 1_000);
      case "wait":
        return value.length === 2 && finiteNumber(a) && a >= 50 && a <= 5_000;
      case "tab":
        return value.length === 2 && finiteNumber(a) && Number.isSafeInteger(a) && a >= 1 && a <= 32;
      default:
        return false;
    }
  }
  if (!isDynamicRecord(value)) return false;
  switch (value.kind) {
    case "click":
      return actionCoord(value.x) && actionCoord(value.y);
    case "scroll":
      return (
        actionCoord(value.x) &&
        actionCoord(value.y) &&
        SCROLL_DIRECTIONS.has(value.direction) &&
        (value.amount === undefined || finiteNumber(value.amount))
      );
    case "drag":
      return actionCoord(value.x) && actionCoord(value.y) && actionCoord(value.x2) && actionCoord(value.y2);
    case "key":
      return isBoundedString(value.name, 32);
    case "type":
      return isBoundedString(value.text, 1_000);
    case "wait":
      return finiteNumber(value.ms) && value.ms >= 50 && value.ms <= 5_000;
    case "tab":
      return finiteNumber(value.id) && Number.isSafeInteger(value.id) && value.id >= 1 && value.id <= 32;
    default:
      return false;
  }
}

function isActionsRecord(value: DynamicRecord): boolean {
  const { mode, summary, actions } = value;
  return (
    Object.keys(value).length === 3 &&
    ACTION_MODES.has(mode) &&
    isBoundedString(summary, 300) &&
    summary.trim().length > 0 &&
    isValueArray(actions) &&
    actions.length > 0 &&
    actions.length <= SCREEN_ASSISTANT_ACTION_LIMIT &&
    actions.every(isStreamedAction)
  );
}

export function screenAssistantActionsText(answer: string): string {
  let data: unknown;
  try {
    data = JSON.parse(answer);
    if (!isDynamicRecord(data)) return "";
    const { mode, summary, actions } = data;
    const text = JSON.stringify({ mode, summary, actions });
    return text.length <= SCREEN_ASSISTANT_REPLY_LIMIT && isDrawingText(text) ? text : "";
  } catch {
    return "";
  }
}

function isDrawingText(text: unknown): text is string {
  if (text === "") return true;
  if (!isBoundedString(text, SCREEN_ASSISTANT_REPLY_LIMIT)) return false;
  let data: unknown;
  try {
    data = JSON.parse(text);
    if (isDynamicRecord(data) && Object.hasOwn(data, "edits")) return isEditsRecord(data);
    if (isDynamicRecord(data) && Object.hasOwn(data, "actions")) return isActionsRecord(data);
    if (
      !isDynamicRecord(data) ||
      Object.keys(data).length !== 2 ||
      data.mode !== "done" ||
      !isValueArray(data.marks) ||
      !data.marks.length ||
      data.marks.length > SCREEN_INK_LIMIT
    )
      return false;
    const ids = new Set<string>();
    for (const mark of data.marks) {
      if (!isScreenInkMark(mark) || mark.kind === "pointer" || ids.has(mark.id)) return false;
      ids.add(mark.id);
    }
    return true;
  } catch {
    return false;
  }
}

export function screenAssistantInkEvent(value: unknown): ScreenAssistantInkEvent | null {
  if (!isDynamicRecord(value) || value.type !== "screen-assistant-ink") return null;
  const { requestId, sequence, text } = value;
  if (
    Object.keys(value).length !== 4 ||
    !isIdentifier(requestId) ||
    !requestId.trim() ||
    !integerInRange(sequence, 1, Number.MAX_SAFE_INTEGER) ||
    !isDrawingText(text)
  )
    throw new Error("Invalid screen assistant drawing event.");
  return { type: value.type, requestId, sequence, text };
}

function isReplyPreview(value: unknown): value is ScreenReplyPreview {
  return (
    isDynamicRecord(value) &&
    isBoundedString(value.reply, 2000) &&
    !!value.reply.trim() &&
    (Object.hasOwn(value, "replyPosition")
      ? Object.keys(value).length === 2 && isScreenReplyPosition(value.replyPosition)
      : Object.keys(value).length === 1)
  );
}

export function screenAssistantPreviewEvent(value: unknown): ScreenAssistantPreviewEvent | null {
  if (!isDynamicRecord(value) || value.type !== "screen-assistant-reply") return screenAssistantInkEvent(value);
  const { requestId, sequence, preview } = value;
  if (
    Object.keys(value).length !== 4 ||
    !isIdentifier(requestId) ||
    !requestId.trim() ||
    !integerInRange(sequence, 1, Number.MAX_SAFE_INTEGER) ||
    (preview !== null && !isReplyPreview(preview))
  )
    throw new Error("Invalid screen assistant reply event.");
  return { type: value.type, requestId, sequence, preview };
}

const PREPARATION_KEYS = new Set(["model", "fastMode"]);
const STEP_KEYS = new Set([...PREPARATION_KEYS, "prompt", "image", "taskId"]);

function isModelChoice(value: DynamicRecord): boolean {
  return (
    (value.model === undefined || isAgentModel(value.model)) &&
    (value.fastMode === undefined || typeof value.fastMode === "boolean")
  );
}

function modelChoice(value: DynamicRecord): ScreenAssistantPreparation {
  return {
    ...(isAgentModel(value.model) ? { model: value.model } : {}),
    ...(typeof value.fastMode === "boolean" ? { fastMode: value.fastMode } : {}),
  };
}

export function parseScreenAssistantPreparation(value: unknown): ScreenAssistantPreparation {
  if (!isDynamicRecord(value) || Object.keys(value).some((key) => !PREPARATION_KEYS.has(key)) || !isModelChoice(value))
    throw new Error("Invalid screen assistant preparation.");
  return modelChoice(value);
}

export function parseScreenAssistantStep(value: unknown): ScreenAssistantStep {
  if (
    !isDynamicRecord(value) ||
    Object.keys(value).some((key) => !STEP_KEYS.has(key)) ||
    !isModelChoice(value) ||
    !isBoundedString(value.prompt, SCREEN_ASSISTANT_PROMPT_LIMIT) ||
    !value.prompt.trim() ||
    (value.taskId !== undefined && (!isIdentifier(value.taskId) || !value.taskId.trim())) ||
    (value.image !== undefined &&
      (!isBoundedString(value.image, SCREEN_ASSISTANT_IMAGE_LIMIT) ||
        !/^\/9j\/[a-zA-Z0-9+/]+={0,2}$/.test(value.image) ||
        value.image.length % 4 !== 0))
  )
    throw new Error("Invalid screen assistant step.");
  return {
    prompt: value.prompt,
    ...(value.image ? { image: value.image } : {}),
    ...(value.taskId ? { taskId: value.taskId } : {}),
    ...modelChoice(value),
  };
}

export function decodeScreenAssistantAnswer(value: unknown): ScreenAssistantAnswer {
  if (
    !isDynamicRecord(value) ||
    Object.keys(value).length !== 2 ||
    !isIdentifier(value.model) ||
    !isBoundedString(value.text, SCREEN_ASSISTANT_REPLY_LIMIT) ||
    !value.text.trim()
  )
    throw new Error("Invalid screen assistant response.");
  return { model: value.model, text: value.text };
}
