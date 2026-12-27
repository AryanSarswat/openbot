import { createRequire } from "node:module";
import { createOpenBotLogger, toLogValue } from "@openbot/logging";
import type * as Koffi from "koffi";

const logger = createOpenBotLogger("windows-window-class");
const requireModule = createRequire(import.meta.url);
const MAX_CLASS_CHARS = 256;

type GetClassName = (window: number, name: Buffer, size: number) => number;

let getClassName: GetClassName | null | undefined;

function loadGetClassName(): GetClassName | null {
  if (getClassName !== undefined) return getClassName;
  try {
    const koffi: typeof Koffi = requireModule("koffi");
    getClassName = koffi.load("user32.dll").func("int __stdcall GetClassNameW(intptr_t window, void *name, int size)");
  } catch (error) {
    getClassName = null;
    logger.warn("Unable to load the Windows window class function:", toLogValue(error));
  }
  return getClassName;
}

export function windowsWindowClass(windowId: number): string | null {
  if (process.platform !== "win32" || !Number.isSafeInteger(windowId)) return null;
  const query = loadGetClassName();
  if (!query) return null;
  try {
    const name = Buffer.alloc(MAX_CLASS_CHARS * 2);
    const length = query(windowId, name, MAX_CLASS_CHARS);
    return length > 0 ? name.toString("utf16le", 0, length * 2) : null;
  } catch (error) {
    logger.warn("Unable to read the class of a window:", toLogValue(error));
    return null;
  }
}
