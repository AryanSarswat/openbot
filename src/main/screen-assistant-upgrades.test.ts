import { EventEmitter } from "node:events";
import {
  type AgentModelOption,
  DEFAULT_GLIDE_PREFERENCES,
  isGlideModel,
  isGlidePreferences,
} from "@openbot/contracts/ipc";
import {
  GLIDE_STATE_MARKER,
  isScreenAssistantProvider,
  parseScreenAssistantStep,
  SCREEN_ASSISTANT_PROVIDERS,
  screenAssistantActionsText,
} from "@openbot/contracts/team-protocol/screen-assistant-v1";
import type { AppTranslate } from "@openbot/i18n";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { ProfileClients } from "../backend/agent/profile-clients";
import { screenInkSnapshot } from "../backend/agent/screen-assistant-ink";
import {
  automaticScreenModel,
  CLICK_RESPONSE_FORMAT,
  screenAssistantModel,
  screenAssistantPrompt,
} from "../backend/agent/screen-assistant-model";
import { WarmGenerations } from "../backend/agent/warm-generations";
import type { AgentClient, DiagnosticOrigin } from "../backend/agent-client";
import {
  type AppServerNotification,
  type AppServerRequest,
  getString,
  isRecord,
  type ResponseDecoder,
} from "../backend/protocol";
import { providerSync } from "../backend/provider-client-effects";
import { ScreenAssistant } from "./screen-assistant";
import { screenButtons, windowWithoutTextField } from "./screen-assistant-buttons";
import { consequentialButton } from "./screen-assistant-consequence";
import { type AssistantTarget, ScreenAssistantDesktop } from "./screen-assistant-desktop";
import { EarlyActions, safeEarlyAction } from "./screen-assistant-early-actions";
import { localCommand } from "./screen-assistant-local";
import {
  assistantPlan,
  assistantPrompt,
  gridToRegionImage,
  type InspectRegion,
  intersectRegion,
  needsAssistantConfirmation,
  privateModeCommand,
  switchDisplayCommand,
  windowRegion,
} from "./screen-assistant-plan";
import { readReplyRequest } from "./screen-assistant-reply";

interface FakeClientEvents {
  notification: [notification: AppServerNotification];
  request: [request: AppServerRequest];
  exit: [error: Error];
  diagnostic: [message: string, origin?: DiagnosticOrigin];
}

class FakeScreenClient extends EventEmitter<FakeClientEvents> implements AgentClient {
  readonly provider: "claude" | "codex" | "antigravity";
  readonly imageInput = () => true;
  running = false;
  threads = 0;
  readonly startedThreads: string[] = [];
  readonly releasedThreads: string[] = [];
  readonly turns: Array<{ threadId: string; text: string }> = [];

  constructor(provider: "claude" | "codex" | "antigravity") {
    super();
    this.provider = provider;
  }

  start(): void {
    this.running = true;
  }

  stop() {
    return Effect.sync(() => {
      this.running = false;
    });
  }

  readonly releaseThread = (threadId: string) =>
    Effect.sync(() => {
      this.releasedThreads.push(threadId);
    });

  request<T>(method: string, params: unknown, decoder: ResponseDecoder<T>) {
    return providerSync(() => decoder(this.#reply(method, params)));
  }

  notify(): void {}
  respond(): void {}
  respondError(): void {}

  #reply(method: string, params: unknown) {
    if (method === "initialize") return {};
    if (method === "config/read") return { config: { mcp_servers: {} } };
    if (method === "thread/start") {
      this.threads += 1;
      const id = `${this.provider}-${this.threads}`;
      this.startedThreads.push(id);
      return { thread: { id } };
    }
    if (method === "turn/start") {
      const threadId = getString(params, "threadId") ?? "";
      const input = isRecord(params) && Array.isArray(params.input) ? params.input : [];
      const text = isRecord(input[0]) && typeof input[0].text === "string" ? input[0].text : "";
      this.turns.push({ threadId, text });
      const turnId = `turn-${this.turns.length}`;
      queueMicrotask(() => {
        this.emit("notification", {
          method: "item/completed",
          params: { threadId, item: { id: turnId, type: "agentMessage", text: '{"mode":"done","reply":"ok"}' } },
        });
        this.emit("notification", {
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "completed" } },
        });
      });
      return { turn: { id: turnId } };
    }
    return {};
  }
}

describe("Glide upgrades", () => {
  it("supports Gemini (antigravity) alongside Claude and Codex", () => {
    expect(SCREEN_ASSISTANT_PROVIDERS).toEqual(["codex", "claude", "antigravity"]);
    expect(isScreenAssistantProvider("antigravity")).toBe(true);
    const gemini: AgentModelOption = {
      provider: "antigravity",
      id: "gemini-4-hydrogen",
      name: "Gemini 4 Hydrogen",
      description: "",
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: ["low", "medium", "high"],
    };
    expect(isGlideModel(gemini)).toBe(true);
    expect(automaticScreenModel([gemini], (provider) => provider === "antigravity")?.id).toBe("gemini-4-hydrogen");
    expect(screenAssistantModel({ provider: "antigravity", model: gemini.id }, [gemini])?.defaultReasoningEffort).toBe(
      "low",
    );
    const prompt = screenAssistantPrompt("antigravity", `${CLICK_RESPONSE_FORMAT}\n{"request":"click save"}`);
    expect(prompt).toContain("four elements in order");
  });

  it("parses compact action arrays and inspect zoom coordinates", () => {
    const compact = assistantPlan(
      JSON.stringify({
        mode: "continue",
        actions: [
          ["click", 500, 250],
          ["type", "hello"],
          ["key", "return"],
          ["key", "t", ["cmd"]],
          ["scroll", 500, 500, "down", 3],
          ["drag", 100, 100, 300, 200, 180],
          ["wait", 250],
        ],
        summary: "Compact actions",
      }),
      { width: 1000, height: 1000 },
    );
    expect(compact?.actions).toEqual([
      { kind: "click", x: 500, y: 250 },
      { kind: "type", text: "hello" },
      { kind: "key", name: "return" },
      { kind: "key", name: "t", modifiers: ["cmd"] },
      { kind: "scroll", x: 500, y: 500, direction: "down", amount: 3 },
      { kind: "drag", x: 100, y: 100, x2: 300, y2: 200, ms: 180 },
      { kind: "wait", ms: 250 },
    ]);

    const inspect = assistantPlan(JSON.stringify({ mode: "continue", actions: [["inspect", 200, 100, 600, 500]] }), {
      width: 1000,
      height: 1000,
    });
    expect(inspect?.actions).toEqual([{ kind: "inspect", x: 200, y: 100, x2: 600, y2: 500 }]);

    const zoomedClick = assistantPlan(
      JSON.stringify({ mode: "done", actions: [["click", 200, 100]], summary: "Click zoomed target" }),
      { width: 400, height: 400 },
      0,
      undefined,
      { width: 400, height: 400 },
      { x: 200, y: 100, x2: 600, y2: 500 },
    );
    expect(zoomedClick?.actions).toEqual([{ kind: "click", x: 400, y: 200 }]);
  });

  it("streams safe actions only and blocks confirmations or dangerous keys", () => {
    const partialSafe = screenInkSnapshot('{"mode":"continue","actions":[["click",120,240],["type","abc"]', (t) => t);
    expect(partialSafe).toContain('"actions":[["click",120,240],["type","abc"]]');
    expect(screenAssistantActionsText(partialSafe)).toContain('"actions"');

    const partialConfirm = screenInkSnapshot('{"mode":"confirm","actions":[["click",120,240]', (t) => t);
    expect(partialConfirm).toBe("");

    expect(safeEarlyAction({ kind: "click", x: 100, y: 100 })).toBe(true);
    expect(safeEarlyAction({ kind: "type", text: "hello world" })).toBe(true);
    expect(safeEarlyAction({ kind: "type", text: "send\nnow" })).toBe(false);
    expect(safeEarlyAction({ kind: "key", name: "return" })).toBe(false);
    expect(safeEarlyAction({ kind: "key", name: "delete" })).toBe(false);
    expect(safeEarlyAction({ kind: "key", name: "tab" })).toBe(true);
    expect(safeEarlyAction({ kind: "open", url: "https://example.com" })).toBe(false);

    const early = new EarlyActions();
    early.offer({
      mode: "continue",
      actions: [
        { kind: "click", x: 100, y: 200 },
        { kind: "key", name: "return" },
      ],
      summary: "step",
    });
    const first = Effect.runSync(early.next());
    expect(first?.from).toBe(0);
    expect(first?.to).toBe(1);
    if (first) {
      early.begin(first);
      early.finish(first);
    }
    const second = Effect.runSync(early.next());
    expect(second).toBeNull();
  });

  it("reuses persistent task threads and strips unchanged static prefixes across steps", async () => {
    const owner = new FakeScreenClient("antigravity");
    const created: FakeScreenClient[] = [];
    const warm = new WarmGenerations({
      ownerFor: () => owner,
      createClient: () => {
        const client = new FakeScreenClient("antigravity");
        created.push(client);
        return client;
      },
      profileClients: new ProfileClients(),
    });
    const model: AgentModelOption = {
      provider: "antigravity",
      id: "gemini-4-hydrogen",
      name: "Gemini 4 Hydrogen",
      description: "",
      defaultReasoningEffort: "low",
      supportedReasoningEfforts: ["low"],
    };
    const staticRules = "STATIC GLIDE RULES";
    try {
      await Effect.runPromise(
        warm.generate(
          "antigravity",
          model,
          `${staticRules}${GLIDE_STATE_MARKER}{"step":0}`,
          undefined,
          [],
          null,
          "screen",
          "task-1",
        ),
      );
      await Effect.runPromise(
        warm.generate(
          "antigravity",
          model,
          `${staticRules}${GLIDE_STATE_MARKER}{"step":1}`,
          undefined,
          [],
          null,
          "screen",
          "task-1",
        ),
      );
      await Effect.runPromise(
        warm.generate(
          "antigravity",
          model,
          `${staticRules}${GLIDE_STATE_MARKER}{"step":0}`,
          undefined,
          [],
          null,
          "screen",
          "task-2",
        ),
      );
      const client = created[0];
      expect(client).toBeDefined();
      expect(client?.turns.length).toBe(3);
      expect(client?.turns[0]?.threadId).toBe(client?.turns[1]?.threadId);
      expect(client?.turns[0]?.text).toContain(staticRules);
      expect(client?.turns[1]?.text).not.toContain(staticRules);
      expect(client?.turns[1]?.text).toContain('{"step":1}');
      expect(client?.turns[2]?.threadId).not.toBe(client?.turns[0]?.threadId);
      expect(client?.turns[2]?.text).toContain(staticRules);
      expect(client?.releasedThreads).toContain(client?.turns[0]?.threadId);
    } finally {
      await Effect.runPromise(warm.dispose());
    }
  });

  it("keeps static prompt prefix stable and accepts taskId in step contract", () => {
    const step = parseScreenAssistantStep({ prompt: "Click Save", taskId: "task-123" });
    expect(step.taskId).toBe("task-123");

    const promptA = assistantPrompt({
      request: "Open inbox",
      source: "typed",
      update: null,
      recent: [],
      memory: "",
      result: "",
      front: "Mail",
      control: true,
      screen: true,
      elapsedMs: 120,
      zoomed: true,
      view: { busy: true, title: "", model: "", reply: null, marks: [], error: null, confirmation: null },
    });
    const promptB = assistantPrompt({
      request: "Close sidebar",
      source: "voice",
      update: null,
      recent: ["User: Open inbox"],
      memory: "notes",
      result: "ok",
      front: "Mail",
      control: true,
      screen: true,
      view: { busy: true, title: "", model: "", reply: null, marks: [], error: null, confirmation: null },
    });
    const prefixA = promptA.split(GLIDE_STATE_MARKER)[0];
    const prefixB = promptB.split(GLIDE_STATE_MARKER)[0];
    expect(prefixA).toBe(prefixB);
    expect(promptA).toContain("elapsedMs");
    expect(promptA).toContain("1:1 zoomed crop");
  });

  it("validates speakReplies preference while staying compatible with 6-key payloads", () => {
    const legacy = {
      input: "push",
      screen: false,
      replySize: 18,
      replyColor: null,
      model: null,
      fastMode: true,
    };
    expect(isGlidePreferences(legacy)).toBe(true);
    expect(isGlidePreferences({ ...DEFAULT_GLIDE_PREFERENCES, speakReplies: true })).toBe(true);
    expect(isGlidePreferences({ ...DEFAULT_GLIDE_PREFERENCES, speakReplies: "yes" })).toBe(false);
  });

  it("supports Windows UIA and Linux AT-SPI buttons and text fields", () => {
    const target = {
      pid: 10,
      windowId: 20,
      appName: "App",
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      title: "Main",
    };
    const display = { x: 0, y: 0, width: 800, height: 600 };
    const makeTree = (role: string, action: string, extraRole: string) => ({
      structuredContent: {
        pid: 10,
        window_id: 20,
        window_title: "Main",
        truncated: false,
        degraded: false,
        snapshot_id: "s1234abcd",
        ui_tree_revision: 1,
        returned_element_count: 2,
        total_element_count: 2,
        window_bounds: { x: 0, y: 0, width: 800, height: 600 },
        elements: [
          {
            role,
            title: "Search",
            element_index: 0,
            element_token: "s1234abcd:0",
            enabled: true,
            hidden: false,
            actions: [action],
            frame: { x: 100, y: 100, w: 80, h: 30 },
          },
          {
            role: extraRole,
            title: "Box",
            element_index: 1,
            element_token: "s1234abcd:1",
            enabled: true,
            hidden: false,
            actions: [],
            frame: { x: 200, y: 100, w: 120, h: 30 },
          },
        ],
      },
    });
    const winTree = makeTree("Button", "Invoke", "Edit");
    const linuxTree = makeTree("push-button", "click", "entry");
    expect(screenButtons(winTree, target, display).map((b) => b.name)).toEqual(["search"]);
    expect(screenButtons(linuxTree, target, display).map((b) => b.name)).toEqual(["search"]);
    expect(windowWithoutTextField(winTree, target)).toBe(false);
    expect(windowWithoutTextField(linuxTree, target)).toBe(false);
  });

  it("handles new zero-model tab, find, and address bar commands", () => {
    const memory = { answering: false, previous: null };
    expect(localCommand("last tab", memory)?.[0]).toMatchObject({
      kind: "input",
      actions: [{ kind: "key", name: "9" }],
    });
    expect(localCommand("first tab", memory)?.[0]).toMatchObject({
      kind: "input",
      actions: [{ kind: "key", name: "1" }],
    });
    expect(localCommand("switch to tab 3", memory)?.[0]).toMatchObject({
      kind: "input",
      actions: [{ kind: "key", name: "3" }],
    });
    expect(localCommand("find on this page", memory)?.[0]).toMatchObject({
      kind: "input",
      actions: [{ kind: "key", name: "f" }],
    });
    expect(localCommand("address bar", memory)?.[0]).toMatchObject({
      kind: "browser",
      action: { kind: "key", name: "l" },
    });
  });

  it("extracts redacted browser URL and tabs from get_browser_state and supports CDP tab switch and readPage", async () => {
    const target = {
      pid: 42,
      windowId: 7,
      appName: "Google Chrome",
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      title: "Docs",
    };
    const cdpCalls: Array<{ targetId: string; tabId: string; method: string }> = [];
    const desktop = new ScreenAssistantDesktop({
      driver: {
        available: () => true,
        stopped: () => false,
        windowWidth: () => Effect.succeed(1200),
        windowElements: () => Effect.succeed(null),
        browserState: () =>
          Effect.succeed({
            target_id: "t1",
            tabs: [
              { tab_id: "tab-a", title: "Docs", url: "https://user:pass@example.com/guide?token=abc", active: true },
              { tab_id: "tab-b", title: "Inbox", url: "https://mail.example.com", active: false },
            ],
          }),
        browserCdp: (_agent, targetId, tabId, method) => {
          cdpCalls.push({ targetId, tabId, method });
          if (method === "Runtime.evaluate")
            return Effect.succeed({ result: { value: "Account status OK token=secret123456" } });
          return Effect.succeed({ ok: true });
        },
        call: () => Effect.succeed({ text: "", image: null }),
        launchApp: () => Effect.succeed(null),
        stop: () => Effect.succeed(false),
        releaseSession: () => Effect.void,
        finishActions: () => undefined,
      },
      windows: () =>
        Effect.succeed({
          windows: [
            {
              pid: target.pid,
              window_id: target.windowId,
              app_name: target.appName,
              title: target.title,
              bounds: target.bounds,
              z_index: 0,
            },
          ],
        }),
      toDesktop: (r) => r,
      fromDesktop: (r) => r,
      coveringWindows: () => new Set(),
      display: { x: 0, y: 0, width: 1200, height: 800 },
      target: { serverId: "local", agentId: "glide" },
      agentName: "Glide",
      permitted: () => true,
    });
    const info = await Effect.runPromise(desktop.browserContext(target));
    expect(info?.url).toBe("https://example.com/guide?token=[redacted]");
    expect(info?.tabs).toEqual([
      { id: 1, title: "Docs", active: true },
      { id: 2, title: "Inbox", active: false },
    ]);

    const readText = await Effect.runPromise(desktop.readBrowserPage(target));
    expect(readText).toContain("Account status OK");
    expect(readText).not.toContain("secret123456");

    await Effect.runPromise(desktop.perform({ kind: "tab", id: 2 }, target));
    expect(cdpCalls.some((call) => call.method === "Page.bringToFront" && call.tabId === "tab-b")).toBe(true);

    const parsedTab = assistantPlan(JSON.stringify({ mode: "done", actions: [["tab", 2]], summary: "Switch tab" }));
    expect(parsedTab?.actions).toEqual([{ kind: "tab", id: 2 }]);
    const parsedRead = assistantPlan(JSON.stringify({ mode: "continue", actions: [["readPage"]] }));
    expect(parsedRead?.actions).toEqual([{ kind: "readPage" }]);
  });

  it("supports private mode window region cropping, voice toggles, and multi-display switching", () => {
    expect(privateModeCommand("only this app")).toBe("lock");
    expect(privateModeCommand("lock to this window")).toBe("lock");
    expect(privateModeCommand("turn on private mode")).toBe("lock");
    expect(privateModeCommand("private mode off")).toBe("unlock");
    expect(privateModeCommand("unlock")).toBe("unlock");
    expect(privateModeCommand("full screen")).toBeNull();

    expect(switchDisplayCommand("switch to the other screen")).toBe("next");
    expect(switchDisplayCommand("next monitor")).toBe("next");
    expect(switchDisplayCommand("previous display")).toBe("prev");
    expect(switchDisplayCommand("click next")).toBeNull();

    const region = windowRegion(
      { x: 0, y: 0, width: 2000, height: 1000 },
      { x: 500, y: 200, width: 1000, height: 600 },
    );
    expect(region).toEqual({ x: 250, y: 200, x2: 750, y2: 800 });

    const zoomed = region ? intersectRegion(region, { x: 100, y: 100, x2: 400, y2: 400 }) : undefined;
    expect(zoomed).toEqual({ x: 250, y: 200, x2: 400, y2: 400 });

    const mappedPointer = region ? gridToRegionImage({ x: 500, y: 500 }, { width: 1000, height: 600 }, region) : null;
    expect(mappedPointer).toEqual({ x: 500, y: 300 });
    expect(region ? gridToRegionImage({ x: 100, y: 500 }, { width: 1000, height: 600 }, region) : null).toBeUndefined();

    const parsedDisplay = assistantPlan(JSON.stringify({ mode: "continue", actions: [["display", "next"]] }));
    expect(parsedDisplay?.actions).toEqual([{ kind: "display", direction: "next" }]);

    const promptMulti = assistantPrompt({
      request: "Check my other monitor",
      source: "voice",
      update: null,
      recent: [],
      memory: "",
      result: "",
      front: "Safari",
      displays: 2,
      control: true,
      screen: true,
      view: { busy: true, title: "", model: "", reply: null, marks: [], error: null, confirmation: null },
    });
    expect(promptMulti).toContain('["display","next"]');

    const promptPrivate = assistantPrompt({
      request: "Summarize this note",
      source: "typed",
      update: null,
      recent: [],
      memory: "",
      result: "",
      front: "Notes",
      lockedApp: "Notes",
      displays: 2,
      control: true,
      screen: true,
      view: { busy: true, title: "", model: "", reply: null, marks: [], error: null, confirmation: null },
    });
    expect(promptPrivate).toContain("Private mode is active and locked to Notes");
    expect(promptPrivate).not.toContain('["display","next"]');
  });

  it("enforces hard private-mode isolation, full-res inspect capture, and zero-model/model display switching", async () => {
    const notes: AssistantTarget = {
      pid: 101,
      windowId: 1,
      appName: "Notes",
      title: "Draft",
      bounds: { x: 200, y: 100, width: 800, height: 600 },
    };
    const slack: AssistantTarget = {
      pid: 202,
      windowId: 2,
      appName: "Slack",
      title: "Private DM",
      bounds: { x: 0, y: 0, width: 1600, height: 1000 },
    };
    let currentFront: AssistantTarget = notes;
    const captureCalls: Array<boolean | undefined> = [];
    const encodeRegions: Array<InspectRegion | undefined> = [];
    const modelPrompts: string[] = [];
    const performed: string[] = [];
    const switchedDirections: Array<"next" | "prev"> = [];
    const replies: string[] = [];
    let busy = false;
    const queuedAnswers: string[] = [];

    const translate: AppTranslate = (key, ...args) => (args[0] ? `${key}:${JSON.stringify(args[0])}` : key);
    const assistant = new ScreenAssistant({
      surface: {
        display: { x: 0, y: 0, width: 2000, height: 1000 },
        panel: () => null,
        cursor: () => ({ x: 400, y: 300 }),
      },
      desktop: {
        available: () => true,
        stopped: () => false,
        stop: () => Effect.void,
        front: () => Effect.succeed(currentFront),
        buttons: () => Effect.succeed([]),
        checkButton: (_target, button) => Effect.succeed(button),
        navigationWithoutField: () => Effect.succeed(false),
        containsPoints: () => true,
        promptCovers: () => false,
        focusAt: () => Effect.succeed(null),
        returnToWindow: () => Effect.succeed(currentFront),
        inputWindow: () => Effect.succeed(currentFront),
        besidePopover: () => Effect.succeed(null),
        appAction: () => Effect.succeed(null),
        menuCommand: () => Effect.succeed(null),
        prepareClick: (target) => Effect.succeed({ target, width: target.bounds.width }),
        pageOnOtherDisplay: false,
        perform: (action) =>
          Effect.sync(() => {
            performed.push(action.kind);
            return currentFront;
          }),
        finish: () => undefined,
      },
      translate,
      sharing: () => true,
      displayCount: () => 2,
      switchDisplay: (direction) => {
        switchedDirections.push(direction);
        return { name: direction === "next" ? "Monitor 2" : "Monitor 1" };
      },
      capture: (fullRes) =>
        Effect.sync(() => {
          captureCalls.push(fullRes);
          return { bgra: new Uint8Array(16), width: 2, height: 2 };
        }),
      encode: (_image, _history, region) => {
        encodeRegions.push(region);
        return { jpeg: "AA==", size: { width: 1000, height: 500 } };
      },
      step: (prompt) =>
        Effect.sync(() => {
          modelPrompts.push(prompt);
          return { text: queuedAnswers.shift() ?? '{"mode":"done","reply":"ok"}', model: "test-model" };
        }),
      preview: () => undefined,
      publish: (view) => {
        busy = view.busy;
        if (view.reply?.text) replies.push(view.reply.text);
      },
      dispose: () => undefined,
    });

    const waitIdle = () => vi.waitFor(() => expect(busy).toBe(false));

    try {
      assistant.command({ kind: "say", text: "only this app" });
      await waitIdle();
      expect(replies.at(-1)).toContain("agent.screenAsk.live.lockedApp");
      expect(replies.at(-1)).toContain("Notes");

      queuedAnswers.push('{"mode":"done","reply":"Read Notes"}');
      assistant.command({ kind: "say", text: "summarize this" });
      await waitIdle();
      expect(captureCalls.at(-1)).toBe(true);
      expect(encodeRegions.at(-1)).toEqual({ x: 100, y: 100, x2: 500, y2: 700 });
      expect(modelPrompts.at(-1)).toContain("Private mode is active and locked to Notes");

      const capturesBefore = captureCalls.length;
      const promptsBefore = modelPrompts.length;
      currentFront = slack;
      assistant.command({ kind: "say", text: "read this message" });
      await waitIdle();
      expect(captureCalls.length).toBe(capturesBefore);
      expect(modelPrompts.length).toBe(promptsBefore);
      expect(replies.at(-1)).toContain("agent.screenAsk.live.lockedAppOther");

      currentFront = notes;
      queuedAnswers.push('{"mode":"continue","actions":[["launch","Slack"]],"summary":"Open Slack"}');
      assistant.command({ kind: "say", text: "open slack" });
      await waitIdle();
      expect(performed).toEqual([]);
      expect(replies.at(-1)).toContain("agent.screenAsk.live.lockedAppOther");

      assistant.command({ kind: "say", text: "unlock" });
      expect(replies.at(-1)).toContain("agent.screenAsk.live.unlockedApp");

      const promptsBeforeSwitch = modelPrompts.length;
      assistant.command({ kind: "say", text: "switch to the other screen" });
      expect(switchedDirections).toEqual(["next"]);
      expect(modelPrompts.length).toBe(promptsBeforeSwitch);
      expect(replies.at(-1)).toContain("Monitor 2");

      queuedAnswers.push(
        '{"mode":"continue","actions":[["inspect",200,100,600,500]]}',
        '{"mode":"done","reply":"Tiny text"}',
      );
      assistant.command({ kind: "say", text: "read the small label" });
      await waitIdle();
      expect(captureCalls.at(-2)).toBe(false);
      expect(captureCalls.at(-1)).toBe(true);
      expect(encodeRegions.at(-1)).toEqual({ x: 200, y: 200, x2: 600, y2: 1000 });

      queuedAnswers.push(
        '{"mode":"continue","actions":[["display","prev"]]}',
        '{"mode":"done","reply":"Checked Monitor 1"}',
      );
      assistant.command({ kind: "say", text: "check my first monitor" });
      await waitIdle();
      expect(switchedDirections).toEqual(["next", "prev"]);
      expect(replies.at(-1)).toBe("Checked Monitor 1");
    } finally {
      assistant.close();
    }
  });

  it("enforces review security and placement fixes (final verbs, Alt+F4/Exit, reply edge)", () => {
    expect(consequentialButton("Authorize acme-app")).toBe(true);
    expect(consequentialButton("Subscribe now")).toBe(true);
    expect(consequentialButton("Donate $50")).toBe(true);
    expect(consequentialButton("Withdraw funds")).toBe(true);
    expect(consequentialButton("Always Allow")).toBe(true);
    expect(consequentialButton("Allow this time")).toBe(true);
    expect(consequentialButton("Settings")).toBe(false);

    expect(
      needsAssistantConfirmation(
        { mode: "done", actions: [{ kind: "key", name: "f4", modifiers: ["alt"] }], summary: "Press shortcut" },
        "check next",
      ),
    ).toBe(true);
    expect(
      needsAssistantConfirmation(
        { mode: "done", actions: [{ kind: "menu", path: ["File", "Exit"] }], summary: "Menu" },
        "check next",
      ),
    ).toBe(true);

    const surface = {
      display: { x: 0, y: 0, width: 1440, height: 900 },
      panel: () => null,
      cursor: () => ({ x: 720, y: 450 }),
    };
    const leftEdge = readReplyRequest("Move the reply to the left of the screen", surface);
    expect(leftEdge?.side).toBeUndefined();
    expect(leftEdge?.location).toMatchObject({ kind: "at" });
    if (leftEdge?.location && typeof leftEdge.location === "object" && "x" in leftEdge.location)
      expect(leftEdge.location.x).toBeLessThan(200);
  });
});
