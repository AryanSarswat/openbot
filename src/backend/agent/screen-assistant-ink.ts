import { SCREEN_INK_LIMIT } from "@openbot/contracts/ipc";
import {
  SCREEN_ASSISTANT_ACTION_LIMIT,
  SCREEN_ASSISTANT_REPLY_LIMIT,
} from "@openbot/contracts/team-protocol/screen-assistant-v1";
import { redactSecrets } from "@openbot/logging";

type Redact = (text: string) => string;

const drawingFields = new Set([
  "mode",
  "title",
  "marks",
  "reply",
  "replyPosition",
  "memory",
  "summary",
  "size",
  "color",
]);
const MAX_DRAWING_DEPTH = 6;

function stringEnd(text: string, start: number) {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '"') return i;
    if (text[i] === "\\") i++;
  }
  return -1;
}

function previewPrefix(text: string, shape: "marks" | "edits" | "actions") {
  const drawing = shape === "marks";
  const scopes: (Set<string> | "{" | "[")[] = [drawing ? new Set<string>() : "{"];
  let field = "";
  let list = "";
  let mode = "";
  let summary = "";
  let arrayStart = -1;
  let actionsClosed = false;
  let end = 0;
  let count = 0;
  let expectMark = true;
  for (let i = 1; i < text.length; i++) {
    const token = text[i];
    if (token === " " || token === "\n" || token === "\r" || token === "\t") continue;
    const depth = scopes.length;
    const opens = token === "[" || token === "{";
    if (drawing && depth === 2 && field === "marks") {
      if (token === "," && !expectMark) {
        expectMark = true;
        continue;
      }
      if (expectMark ? !opens || count >= SCREEN_INK_LIMIT : token !== "]") return null;
    }
    if (token === '"') {
      const last = stringEnd(text, i);
      if (last < 0) break;
      let next = last + 1;
      const limit = drawing ? text.length : Math.min(text.length, last + 20);
      while (next < limit && /\s/u.test(text.charAt(next))) next++;
      const raw = text.slice(i + 1, last);
      if (next < limit && text[next] === ":") {
        if (drawing) {
          const keys = scopes.at(-1);
          if (!(keys instanceof Set) || raw.includes("\\") || keys.has(raw) || (depth === 1 && !drawingFields.has(raw)))
            return null;
          keys.add(raw);
        }
        if (depth === 1) {
          field = raw;
          if (shape === "actions" && (field === "repeat" || field === "check" || field === "edits")) return null;
        } else if (depth === 2) list = raw;
      } else if (shape === "actions" && depth === 1) {
        if (field === "mode") {
          if (raw !== "done" && raw !== "continue") return null;
          mode = raw;
        } else if (field === "summary") summary = text.slice(i, last + 1);
      }
      i = last;
    } else if (opens) {
      if (drawing) {
        if (depth >= MAX_DRAWING_DEPTH) return null;
        if (field === "replyPosition") {
          if (depth !== 1 || token !== "{") return null;
        } else if (depth === 1 && (field !== "marks" || token !== "[" || count)) return null;
      } else if (shape === "actions" && depth === 1 && field === "actions" && token === "[") {
        if (arrayStart >= 0) return null;
        arrayStart = i;
      }
      scopes.push(drawing && token === "{" ? new Set<string>() : token);
    } else if (token === "]" || token === "}") {
      if (!depth || (scopes.pop() === "[") !== (token === "]")) return null;
      if (drawing) {
        if (depth === 1) return i === text.length - 1 ? text : null;
        if (depth !== 3) continue;
        expectMark = false;
      } else if (shape === "edits") {
        if (field !== "edits" || list !== "items") continue;
        if (depth < 4) break;
        if (depth !== 4) continue;
      } else {
        if (field !== "actions" || actionsClosed) continue;
        if (depth < 3) actionsClosed = true;
        if (depth !== 3) continue;
        if (count >= SCREEN_ASSISTANT_ACTION_LIMIT) return null;
      }
      end = i + 1;
      count++;
    }
  }
  if (!end) return null;
  if (shape === "edits") return `${text.slice(0, end)}]}}`;
  if (drawing) return `${text.slice(0, end)}]}`;
  if (!mode || arrayStart < 0 || arrayStart >= end || !summary) return null;
  return `{"mode":"${mode}","summary":${summary},"actions":${text.slice(arrayStart, end)}]}`;
}

export function redactScreenAnswer(answer: string, redact: Redact): string {
  if (answer.length > SCREEN_ASSISTANT_REPLY_LIMIT) return "";
  let start = 0;
  let result = "";
  if (answer.includes("\\")) {
    for (let i = 0; i < answer.length; i++) {
      if (answer[i] !== '"') continue;
      const end = stringEnd(answer, i);
      if (end < 0) return "";
      const quoted = answer.slice(i, end + 1);
      if (quoted.includes("\\")) {
        let value: unknown;
        try {
          value = JSON.parse(quoted);
        } catch {
          return "";
        }
        if (typeof value !== "string") return "";
        const safe = redact(value);
        if (safe !== value) {
          result += answer.slice(start, i) + JSON.stringify(safe);
          if (result.length > SCREEN_ASSISTANT_REPLY_LIMIT) return "";
          start = end + 1;
        }
      }
      i = end;
    }
  }
  const safe = redact(result + answer.slice(start));
  return safe.length <= SCREEN_ASSISTANT_REPLY_LIMIT ? safe : "";
}

function inkCandidate(prefix: string) {
  if (prefix.length > SCREEN_ASSISTANT_REPLY_LIMIT) return "";
  const text = prefix.trim();
  if (!text.startsWith("{")) return "";
  const candidate = previewPrefix(text, "marks") ?? previewPrefix(text, "edits") ?? previewPrefix(text, "actions");
  return candidate && candidate.length <= SCREEN_ASSISTANT_REPLY_LIMIT ? candidate : "";
}

function safeInk(candidate: string, redact: Redact) {
  return candidate && redactScreenAnswer(candidate, redact) === candidate ? candidate : "";
}

export function screenInkSnapshot(prefix: string, redact: Redact) {
  return safeInk(inkCandidate(prefix), redact);
}

export function screenInkObserver(snapshot: () => Redact, observe: (text: string, redact: Redact) => void) {
  let previous = "";
  return (prefix: string) => {
    const candidate = inkCandidate(prefix);
    if (candidate === previous) return;
    previous = candidate;
    const redact = candidate ? snapshot() : redactSecrets;
    observe(safeInk(candidate, redact), redact);
  };
}
