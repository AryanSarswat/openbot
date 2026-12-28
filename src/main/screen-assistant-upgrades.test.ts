import { EventEmitter } from "node:events";
import { type AgentModelOption, isGlideModel } from "@openbot/contracts/ipc";
import {
  GLIDE_STATE_MARKER,
  isScreenAssistantProvider,
  parseScreenAssistantStep,
  SCREEN_ASSISTANT_PROVIDERS,
  screenAssistantActionsText,
} from "@openbot/contracts/team-protocol/screen-assistant-v1";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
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
import { EarlyActions, safeEarlyAction } from "./screen-assistant-early-actions";
import { assistantPlan, assistantPrompt } from "./screen-assistant-plan";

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
});
