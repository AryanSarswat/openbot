import { createRequire } from "node:module";
import { createOpenBotLogger, toLogValue } from "@openbot/logging";
import type * as Koffi from "koffi";

const logger = createOpenBotLogger("windows-open-windows");
const requireModule = createRequire(import.meta.url);
const MAX_TEXT_CHARS = 512;
const MAX_WINDOWS = 4_096;

type ReadText = (window: number, text: Buffer, size: number) => number;

interface WindowApi {
  className: ReadText;
  title: ReadText;
  isVisible: (window: number) => number;
  processOf: (window: number, pid: [number]) => number;
  next: (parent: number, after: number, windowClass: null, title: null) => number;
}

export interface OpenWindow {
  pid: number;
  windowClass: string;
  title: string;
}

export interface OpenWindows {
  classOf: (windowId: number) => string | null;
  visible: () => OpenWindow[];
}

let windowApi: WindowApi | null | undefined;

function loadWindowApi(): WindowApi | null {
  if (windowApi !== undefined) return windowApi;
  if (process.platform !== "win32") return null;
  try {
    const koffi: typeof Koffi = requireModule("koffi");
    const user32 = koffi.load("user32.dll");
    windowApi = {
      className: user32.func("int __stdcall GetClassNameW(intptr_t window, void *name, int size)"),
      title: user32.func("int __stdcall GetWindowTextW(intptr_t window, void *text, int size)"),
      isVisible: user32.func("int __stdcall IsWindowVisible(intptr_t window)"),
      processOf: user32.func("uint32_t __stdcall GetWindowThreadProcessId(intptr_t window, _Out_ uint32_t *pid)"),
      next: user32.func(
        "intptr_t __stdcall FindWindowExW(intptr_t parent, intptr_t after, const char16_t *windowClass, const char16_t *title)",
      ),
    };
  } catch (error) {
    windowApi = null;
    logger.warn("Unable to load the Windows window functions:", toLogValue(error));
  }
  return windowApi;
}

function textOf(read: ReadText, window: number): string {
  const text = Buffer.alloc(MAX_TEXT_CHARS * 2);
  const length = read(window, text, MAX_TEXT_CHARS);
  return length > 0 ? text.toString("utf16le", 0, length * 2) : "";
}

function withWindowApi<T>(read: (api: WindowApi) => T, fallback: T): T {
  const api = loadWindowApi();
  if (!api) return fallback;
  try {
    return read(api);
  } catch (error) {
    logger.warn("Unable to read the open windows:", toLogValue(error));
    return fallback;
  }
}

export const windowsOpenWindows: OpenWindows = {
  classOf: (windowId) =>
    Number.isSafeInteger(windowId) ? withWindowApi((api) => textOf(api.className, windowId) || null, null) : null,
  visible: () =>
    withWindowApi((api) => {
      const windows: OpenWindow[] = [];
      let window = api.next(0, 0, null, null);
      for (let seen = 0; window && seen < MAX_WINDOWS; seen++) {
        if (api.isVisible(window)) {
          const pid: [number] = [0];
          api.processOf(window, pid);
          windows.push({ pid: pid[0], windowClass: textOf(api.className, window), title: textOf(api.title, window) });
        }
        window = api.next(0, window, null, null);
      }
      return windows;
    }, []),
};
