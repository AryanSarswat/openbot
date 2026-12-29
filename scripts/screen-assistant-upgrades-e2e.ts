import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { type AgentModelOption, isGlideModel } from "@openbot/contracts/ipc";
import {
  GLIDE_STATE_MARKER,
  isScreenAssistantProvider,
  parseScreenAssistantStep,
  SCREEN_ASSISTANT_PROVIDERS,
  screenAssistantActionsText,
} from "@openbot/contracts/team-protocol/screen-assistant-v1";
import type { AppTranslate } from "@openbot/i18n";
import { Effect } from "effect";
import { ProfileClients } from "../src/backend/agent/profile-clients";
import { screenInkSnapshot } from "../src/backend/agent/screen-assistant-ink";
import {
  automaticScreenModel,
  CLICK_RESPONSE_FORMAT,
  screenAssistantModel,
  screenAssistantPrompt,
} from "../src/backend/agent/screen-assistant-model";
import { WarmGenerations } from "../src/backend/agent/warm-generations";
import type { AgentClient, DiagnosticOrigin } from "../src/backend/agent-client";
import {
  type AppServerNotification,
  type AppServerRequest,
  getString,
  isRecord,
  type ResponseDecoder,
} from "../src/backend/protocol";
import { providerSync } from "../src/backend/provider-client-effects";
import { ScreenAssistant } from "../src/main/screen-assistant";
import { screenButtons, windowWithoutTextField } from "../src/main/screen-assistant-buttons";
import { consequentialButton } from "../src/main/screen-assistant-consequence";
import { type AssistantTarget, ScreenAssistantDesktop } from "../src/main/screen-assistant-desktop";
import { EarlyActions, safeEarlyAction } from "../src/main/screen-assistant-early-actions";
import { localCommand } from "../src/main/screen-assistant-local";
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
} from "../src/main/screen-assistant-plan";
import { readReplyRequest } from "../src/main/screen-assistant-reply";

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

async function runChecks() {
  assert.deepEqual(SCREEN_ASSISTANT_PROVIDERS, ["codex", "claude", "antigravity"]);
  assert.equal(isScreenAssistantProvider("antigravity"), true);
  const gemini: AgentModelOption = {
    provider: "antigravity",
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    description: "",
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: ["low", "medium", "high"],
  };
  assert.equal(isGlideModel(gemini), true);
  assert.equal(automaticScreenModel([gemini], (provider) => provider === "antigravity")?.id, "gemini-4-hydrogen");
  assert.equal(
    screenAssistantModel({ provider: "antigravity", model: gemini.id }, [gemini])?.defaultReasoningEffort,
    "low",
  );
  assert.ok(
    screenAssistantPrompt("antigravity", `${CLICK_RESPONSE_FORMAT}\n{"request":"click save"}`).includes(
      "four elements in order",
    ),
  );

  const compact = assistantPlan(
    JSON.stringify({
      mode: "continue",
      summary: "Compact actions",
      actions: [
        ["click", 500, 250],
        ["type", "hello"],
        ["key", "return"],
        ["key", "t", ["cmd"]],
        ["scroll", 500, 500, "down", 3],
        ["drag", 100, 100, 300, 200, 180],
        ["wait", 250],
      ],
    }),
    { width: 1000, height: 1000 },
  );
  assert.deepEqual(compact?.actions, [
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
  assert.deepEqual(inspect?.actions, [{ kind: "inspect", x: 200, y: 100, x2: 600, y2: 500 }]);

  const zoomedClick = assistantPlan(
    JSON.stringify({ mode: "done", actions: [["click", 200, 100]], summary: "Click zoomed target" }),
    { width: 400, height: 400 },
    0,
    undefined,
    { width: 400, height: 400 },
    { x: 200, y: 100, x2: 600, y2: 500 },
  );
  assert.deepEqual(zoomedClick?.actions, [{ kind: "click", x: 400, y: 200 }]);

  const partialWithoutSummary = screenInkSnapshot('{"mode":"continue","actions":[["click",120,240]', (t) => t);
  assert.equal(partialWithoutSummary, "");

  const partialWithSummary = screenInkSnapshot(
    '{"mode":"continue","summary":"Click search","actions":[["click",120,240],["type","abc"]',
    (t) => t,
  );
  assert.ok(partialWithSummary.includes('"actions":[["click",120,240],["type","abc"]]'));
  assert.ok(screenAssistantActionsText(partialWithSummary).includes('"summary":"Click search"'));

  const partialWithRepeat = screenInkSnapshot(
    '{"mode":"continue","summary":"Nudge","actions":[["key","right"]],"repeat":{"count":4',
    (t) => t,
  );
  assert.equal(partialWithRepeat, "");

  assert.equal(
    screenInkSnapshot('{"mode":"confirm","summary":"Send","actions":[["click",120,240]', (t) => t),
    "",
  );

  assert.equal(safeEarlyAction({ kind: "click", x: 100, y: 100 }), true);
  assert.equal(safeEarlyAction({ kind: "type", text: "hello world" }), true);
  assert.equal(safeEarlyAction({ kind: "type", text: "send\nnow" }), false);
  assert.equal(safeEarlyAction({ kind: "key", name: "return" }), false);
  assert.equal(safeEarlyAction({ kind: "key", name: "space" }), false);
  assert.equal(safeEarlyAction({ kind: "key", name: "delete" }), false);
  assert.equal(safeEarlyAction({ kind: "key", name: "tab" }), true);
  assert.equal(safeEarlyAction({ kind: "open", url: "https://example.com" }), false);

  const early = new EarlyActions();
  early.offer({
    mode: "continue",
    actions: [{ kind: "click", x: 100, y: 200 }],
    summary: "Submit payment",
  });
  early.close();
  assert.equal(Effect.runSync(early.next()), null);

  const safeEarly = new EarlyActions();
  safeEarly.offer({
    mode: "continue",
    actions: [
      { kind: "click", x: 100, y: 200 },
      { kind: "key", name: "return" },
    ],
    summary: "Focus search",
  });
  const first = Effect.runSync(safeEarly.next());
  assert.equal(first?.from, 0);
  assert.equal(first?.to, 1);
  if (first) {
    safeEarly.begin(first);
    safeEarly.finish(first);
  }
  assert.equal(Effect.runSync(safeEarly.next()), null);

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
  const staticRules = "STATIC GLIDE RULES";
  try {
    await Effect.runPromise(
      warm.generate(
        "antigravity",
        gemini,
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
        gemini,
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
        gemini,
        `${staticRules}${GLIDE_STATE_MARKER}{"step":0}`,
        undefined,
        [],
        null,
        "screen",
        "task-2",
      ),
    );
    const client = created[0];
    assert.ok(client);
    assert.equal(client.turns.length, 3);
    assert.equal(client.turns[0]?.threadId, client.turns[1]?.threadId);
    assert.ok(client.turns[0]?.text.includes(staticRules));
    assert.ok(!client.turns[1]?.text.includes(staticRules));
    assert.ok(client.turns[1]?.text.includes('{"step":1}'));
    assert.notEqual(client.turns[2]?.threadId, client.turns[0]?.threadId);
    assert.ok(client.turns[2]?.text.includes(staticRules));
    assert.ok(client.releasedThreads.includes(client.turns[0]?.threadId ?? ""));
  } finally {
    await Effect.runPromise(warm.dispose());
  }

  assert.equal(parseScreenAssistantStep({ prompt: "Click Save", taskId: "task-123" }).taskId, "task-123");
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
  assert.equal(promptA.split(GLIDE_STATE_MARKER)[0], promptB.split(GLIDE_STATE_MARKER)[0]);

  const winTarget = {
    pid: 10,
    windowId: 20,
    appName: "App",
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    title: "Main",
  };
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
      window_bounds: { x: 0, y: 0, width: 1600, height: 1200 },
      elements: [
        {
          role,
          title: "Search",
          element_index: 0,
          element_token: "s1234abcd:0",
          enabled: true,
          hidden: false,
          actions: [action],
          frame: { x: 200, y: 200, w: 160, h: 60 },
        },
        {
          role: extraRole,
          title: "Box",
          element_index: 1,
          element_token: "s1234abcd:1",
          enabled: true,
          hidden: false,
          actions: [],
          frame: { x: 400, y: 200, w: 240, h: 60 },
        },
      ],
    },
  });
  const halfScale = (rect: { x: number; y: number; width: number; height: number }) => ({
    x: rect.x / 2,
    y: rect.y / 2,
    width: rect.width / 2,
    height: rect.height / 2,
  });
  const winTree = makeTree("Button", "Invoke", "Edit");
  const linuxTree = makeTree("push-button", "click", "entry");
  assert.deepEqual(
    screenButtons(winTree, winTarget, { x: 0, y: 0, width: 800, height: 600 }, halfScale).map((b) => b.name),
    ["search"],
  );
  assert.deepEqual(
    screenButtons(linuxTree, winTarget, { x: 0, y: 0, width: 800, height: 600 }, halfScale).map((b) => b.name),
    ["search"],
  );
  assert.equal(windowWithoutTextField(winTree, winTarget), false);
  assert.equal(windowWithoutTextField(linuxTree, winTarget), false);

  const memory = { answering: false, previous: null };
  assert.equal(localCommand("last tab", memory)?.[0]?.kind, "input");
  assert.equal(localCommand("first tab", memory)?.[0]?.kind, "input");
  assert.equal(localCommand("switch to tab 3", memory)?.[0]?.kind, "input");
  assert.equal(localCommand("find on this page", memory)?.[0]?.kind, "input");
  assert.equal(localCommand("address bar", memory)?.[0]?.kind, "browser");

  const chromeTarget: AssistantTarget = {
    pid: 42,
    windowId: 7,
    appName: "Google Chrome",
    bounds: { x: 0, y: 0, width: 1200, height: 800 },
    title: "Docs",
  };
  const safariTarget: AssistantTarget = {
    pid: 99,
    windowId: 8,
    appName: "Safari",
    bounds: { x: 0, y: 0, width: 1200, height: 800 },
    title: "Private",
  };
  let activeWin: AssistantTarget = chromeTarget;
  let extraWindows: Array<{
    pid: number;
    window_id: number;
    app_name: string;
    title: string;
    bounds: { x: number; y: number; width: number; height: number };
    z_index: number;
  }> = [];
  const driverCalls: Array<{ tool: string; windowId: unknown; key: unknown }> = [];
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
      call: (_agent, tool, args) => {
        driverCalls.push({ tool, windowId: args.window_id, key: args.key });
        if (tool === "bring_to_front") {
          const targetId = args.window_id;
          extraWindows = extraWindows.map((win) =>
            win.window_id === targetId ? { ...win, z_index: 99 } : { ...win, z_index: Math.min(win.z_index, 1) },
          );
        }
        return Effect.succeed({ text: "", image: null });
      },
      launchApp: () => Effect.succeed(null),
      stop: () => Effect.succeed(false),
      releaseSession: () => Effect.void,
      finishActions: () => undefined,
    },
    windows: () =>
      Effect.succeed({
        windows: [
          {
            pid: activeWin.pid,
            window_id: activeWin.windowId,
            app_name: activeWin.appName,
            title: activeWin.title,
            bounds: activeWin.bounds,
            z_index: 5,
          },
          ...extraWindows,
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
  const info = await Effect.runPromise(desktop.browserContext(chromeTarget));
  assert.equal(info?.url, "https://example.com/guide?token=[redacted]");
  assert.equal(info?.tabs?.length, 2);

  const readText = await Effect.runPromise(desktop.readBrowserPage(chromeTarget));
  assert.ok(readText?.includes("Account status OK"));
  assert.ok(!readText?.includes("secret123456"));

  activeWin = safariTarget;
  assert.equal(await Effect.runPromise(desktop.readBrowserPage(safariTarget)), null);

  activeWin = chromeTarget;
  await Effect.runPromise(desktop.perform({ kind: "tab", id: 2 }, chromeTarget));
  assert.ok(cdpCalls.some((call) => call.method === "Page.bringToFront" && call.tabId === "tab-b"));

  extraWindows = [
    {
      pid: 303,
      window_id: 30,
      app_name: "Discord",
      title: "Discord",
      bounds: { x: 1600, y: 100, width: 1000, height: 700 },
      z_index: 2,
    },
  ];
  assert.deepEqual(await Effect.runPromise(desktop.appAction("Discord", false)), { kind: "focus", app: "Discord" });
  driverCalls.length = 0;
  await Effect.runPromise(desktop.perform({ kind: "focus", app: "Discord" }, chromeTarget));
  assert.equal(driverCalls.at(-1)?.tool, "bring_to_front");
  assert.equal(driverCalls.at(-1)?.windowId, 30);
  assert.deepEqual(desktop.takeAppOnOtherDisplay(), {
    appName: "Discord",
    bounds: { x: 1600, y: 100, width: 1000, height: 700 },
  });
  assert.equal(desktop.takeAppOnOtherDisplay(), null);

  if (process.platform === "darwin") {
    extraWindows = [
      {
        pid: chromeTarget.pid,
        window_id: 99,
        app_name: chromeTarget.appName,
        title: "YouTube",
        bounds: { x: 1600, y: 100, width: 1000, height: 700 },
        z_index: 20,
      },
    ];
    driverCalls.length = 0;
    await Effect.runPromise(desktop.perform({ kind: "key", name: "l" }, chromeTarget, { shortcut: true }));
    const bringIndex = driverCalls.findIndex(
      (call) => call.tool === "bring_to_front" && call.windowId === chromeTarget.windowId,
    );
    const keyIndex = driverCalls.findIndex((call) => call.tool === "press_key" && call.key === "l");
    assert.ok(bringIndex >= 0 && keyIndex > bringIndex);
  }
  extraWindows = [];

  const hoistedUndo = assistantPlan(
    '{"mode":"continue","summary":"Delete board","actions":[{"kind":"key","name":"delete","undoable":true}]}',
  );
  assert.equal(hoistedUndo?.undoable, true);
  assert.deepEqual(hoistedUndo?.actions, [{ kind: "key", name: "delete" }]);

  const collapsedDisplay = assistantPlan(
    '{"mode":"continue","summary":"Switch to Discord","actions":[["display","next"],["focus","Discord"]]}',
  );
  assert.deepEqual(collapsedDisplay?.actions, [{ kind: "display", direction: "next" }]);

  const nullUpdate = assistantPlan(
    '{"mode":"continue","update":null,"summary":"Open Discord","actions":[["launch","Discord"]]}',
  );
  assert.deepEqual(nullUpdate?.actions, [{ kind: "launch", app: "Discord" }]);

  const launchText = assistantPlan(
    '{"mode":"continue","summary":"Launch Discord","actions":[{"kind":"launch","text":"Discord"}]}',
  );
  assert.deepEqual(launchText?.actions, [{ kind: "launch", app: "Discord" }]);

  const keyAliasPlan = assistantPlan(
    '{"mode":"done","memory":null,"check":null,"summary":"Submit","actions":[{"kind":"key","name":"Enter","modifiers":["command"]}]}',
  );
  assert.deepEqual(keyAliasPlan?.actions, [{ kind: "key", name: "return", modifiers: ["cmd"] }]);
  assert.ok(desktop.openApps().includes("Google Chrome"));

  if (process.platform === "darwin") {
    const rightHalfChrome: AssistantTarget = {
      pid: 42,
      windowId: 7,
      appName: "Google Chrome",
      bounds: { x: 600, y: 0, width: 600, height: 800 },
      title: "Docs",
    };
    activeWin = rightHalfChrome;
    extraWindows = [
      {
        pid: 88,
        window_id: 88,
        app_name: "T3 Code",
        title: "Editor",
        bounds: { x: 0, y: 0, width: 580, height: 800 },
        z_index: 50,
      },
    ];
    driverCalls.length = 0;
    await Effect.runPromise(desktop.perform({ kind: "click", x: 750, y: 500 }, rightHalfChrome, { shortcut: true }));
    assert.ok(!driverCalls.some((call) => call.tool === "bring_to_front"));
    assert.ok(driverCalls.some((call) => call.tool === "click"));
    extraWindows = [];
    activeWin = chromeTarget;
  }

  assert.equal(privateModeCommand("only this app"), "lock");
  assert.equal(privateModeCommand("unlock"), "unlock");
  assert.equal(privateModeCommand("full screen"), null);
  assert.equal(switchDisplayCommand("switch to the other screen"), "next");
  assert.equal(switchDisplayCommand("previous display"), "prev");
  assert.equal(switchDisplayCommand("click next"), null);

  const region = windowRegion({ x: 0, y: 0, width: 2000, height: 1000 }, { x: 500, y: 200, width: 1000, height: 600 });
  assert.deepEqual(region, { x: 250, y: 200, x2: 750, y2: 800 });
  assert.deepEqual(region ? intersectRegion(region, { x: 100, y: 100, x2: 400, y2: 400 }) : undefined, {
    x: 250,
    y: 200,
    x2: 400,
    y2: 400,
  });
  assert.deepEqual(region ? gridToRegionImage({ x: 500, y: 500 }, { width: 1000, height: 600 }, region) : null, {
    x: 500,
    y: 300,
  });

  assert.equal(consequentialButton("Authorize acme-app"), true);
  assert.equal(consequentialButton("Subscribe now"), true);
  assert.equal(consequentialButton("Always Allow"), true);
  assert.equal(consequentialButton("Settings"), false);
  assert.equal(
    needsAssistantConfirmation(
      { mode: "done", actions: [{ kind: "key", name: "f4", modifiers: ["alt"] }], summary: "Press shortcut" },
      "check next",
    ),
    true,
  );
  const leftEdge = readReplyRequest("Move the reply to the left of the screen", {
    display: { x: 0, y: 0, width: 1440, height: 900 },
    panel: () => null,
    cursor: () => ({ x: 720, y: 450 }),
  });
  assert.deepEqual(leftEdge, { kind: "move", location: { kind: "at", x: 0, y: 500 } });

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
  const switchedPoints: Array<{ x: number; y: number }> = [];
  let pendingOtherDisplayApp: {
    appName: string;
    bounds: { x: number; y: number; width: number; height: number };
  } | null = null;
  const replies: string[] = [];
  const queuedAnswers: string[] = [];
  let onStep: ((prompt: string) => void) | null = null;
  const viewEvents = new EventEmitter();
  let busy = false;
  let lastError: string | null = null;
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
      takeAppOnOtherDisplay: () => {
        const match = pendingOtherDisplayApp;
        pendingOtherDisplayApp = null;
        return match;
      },
      perform: (action) =>
        Effect.sync(() => {
          performed.push(action.kind);
          if (action.kind === "focus" && action.app === "Discord") {
            pendingOtherDisplayApp = { appName: "Discord", bounds: { x: 2200, y: 100, width: 1000, height: 700 } };
          }
          return currentFront;
        }),
      finish: () => undefined,
    },
    translate,
    sharing: () => true,
    displayCount: () => 2,
    switchDisplay: (direction) => {
      switchedDirections.push(direction);
      return { label: direction === "next" ? "Monitor 2" : null, index: direction === "next" ? 2 : 1 };
    },
    switchDisplayToPoint: (point) => {
      switchedPoints.push(point);
      return { label: "Monitor 2", index: 2 };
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
        onStep?.(prompt);
        return { text: queuedAnswers.shift() ?? '{"mode":"done","reply":"ok"}', model: "test-model" };
      }),
    preview: () => undefined,
    publish: (view) => {
      busy = view.busy;
      lastError = view.error;
      if (view.reply?.text) replies.push(view.reply.text);
      if (!busy) viewEvents.emit("idle");
    },
    dispose: () => undefined,
  });

  const waitIdle = () =>
    busy
      ? new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Assistant did not become idle.")), 4_000);
          viewEvents.once("idle", () => {
            clearTimeout(timer);
            resolve();
          });
        })
      : Promise.resolve();

  try {
    assistant.command({ kind: "say", text: "only this app" });
    await waitIdle();
    assert.equal(lastError, null);
    assert.ok(replies.at(-1)?.includes("agent.screenAsk.live.lockedApp"));

    queuedAnswers.push('{"mode":"done","reply":"Read Notes"}');
    assistant.command({ kind: "say", text: "summarize this" });
    await waitIdle();
    assert.equal(lastError, null);
    assert.equal(captureCalls.at(-1), true);
    assert.deepEqual(encodeRegions.at(-1), { x: 100, y: 100, x2: 500, y2: 700 });

    const capturesBefore = captureCalls.length;
    const promptsBefore = modelPrompts.length;
    currentFront = slack;
    assistant.command({ kind: "say", text: "read this message" });
    await waitIdle();
    assert.equal(lastError, null);
    assert.equal(captureCalls.length, capturesBefore);
    assert.equal(modelPrompts.length, promptsBefore);
    assert.ok(replies.at(-1)?.includes("agent.screenAsk.live.lockedAppOther"));

    currentFront = notes;
    const promptsBeforeLaunch = modelPrompts.length;
    const repliesBeforeLaunch = replies.length;
    queuedAnswers.push('{"mode":"continue","actions":[["launch","Slack"]],"summary":"Open Slack"}');
    assistant.command({ kind: "say", text: "open slack" });
    await waitIdle();
    assert.equal(lastError, null);
    assert.equal(modelPrompts.length, promptsBeforeLaunch + 1);
    assert.equal(queuedAnswers.length, 0);
    assert.ok(replies.length > repliesBeforeLaunch);
    assert.ok(replies.at(-1)?.includes("agent.screenAsk.live.lockedAppOther"));
    assert.deepEqual(performed, []);

    assistant.command({ kind: "say", text: "unlock" });
    assert.ok(replies.at(-1)?.includes("agent.screenAsk.live.unlockedApp"));

    const promptsBeforeSwitch = modelPrompts.length;
    assistant.command({ kind: "say", text: "switch to the other screen" });
    await waitIdle();
    assert.deepEqual(switchedDirections, ["next"]);
    assert.equal(modelPrompts.length, promptsBeforeSwitch);
    assert.ok(replies.at(-1)?.includes("Monitor 2"));

    queuedAnswers.push(
      '{"mode":"continue","actions":[["inspect",200,100,600,500]]}',
      '{"mode":"done","reply":"Tiny text"}',
    );
    assistant.command({ kind: "say", text: "read the small label" });
    await waitIdle();
    assert.equal(captureCalls.at(-2), false);
    assert.equal(captureCalls.at(-1), true);
    assert.deepEqual(encodeRegions.at(-1), { x: 200, y: 200, x2: 600, y2: 1000 });

    queuedAnswers.push(
      '{"mode":"continue","actions":[["display","prev"]]}',
      '{"mode":"done","reply":"Checked Monitor 1"}',
    );
    assistant.command({ kind: "say", text: "check my first monitor" });
    await waitIdle();
    assert.deepEqual(switchedDirections, ["next", "prev"]);
    assert.equal(replies.at(-1), "Checked Monitor 1");

    queuedAnswers.push(
      '{"mode":"continue","summary":"Focus Discord","actions":[["focus","Discord"]]}',
      '{"mode":"done","reply":"Ready in Discord"}',
    );
    assistant.command({ kind: "say", text: "go to Discord" });
    await waitIdle();
    assert.deepEqual(switchedPoints, [{ x: 2700, y: 450 }]);
    assert.ok(modelPrompts.at(-1)?.includes("Focused Discord and switched Glide to Monitor 2"));
    assert.equal(replies.at(-1), "Ready in Discord");

    let drawCalls = 0;
    onStep = () => {
      if (++drawCalls === 2) assistant.command({ kind: "say", text: "tell me the next step" });
    };
    queuedAnswers.push(
      '{"mode":"done","summary":"Draw a line","edits":{"tools":{"line":"l"},"items":[["line",200,200,500,200]]}}',
      '{"mode":"done","summary":"Retry the line","edits":{"tools":{"line":"l"},"items":[["line",200,200,500,200]]}}',
      '{"mode":"done","reply":"Next step handled"}',
    );
    assistant.command({ kind: "say", text: "draw a line" });
    await waitIdle();
    onStep = null;
    assert.equal(lastError, null);
    assert.equal(replies.at(-1), "Next step handled");
  } finally {
    assistant.close();
  }
  process.stdout.write("screen-assistant-upgrades-e2e: PASS\n");
}

await runChecks();
