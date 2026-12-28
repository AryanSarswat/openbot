import { GLIDE_STATE_MARKER } from "@openbot/contracts/team-protocol/screen-assistant-v1";
import { Effect } from "effect";
import { screenInkSnapshot } from "../src/backend/agent/screen-assistant-ink";
import { EarlyActions } from "../src/main/screen-assistant-early-actions";
import { screenTiles } from "../src/main/screen-assistant-frames";
import { localCommand } from "../src/main/screen-assistant-local";
import { assistantPlan, assistantPrompt } from "../src/main/screen-assistant-plan";
import { replyRegions } from "../src/main/screen-assistant-reply";
import { spread } from "./dev-automation/bench-stats";

const ROUNDS = 30;
const WIDTH = 1440;
const HEIGHT = 900;

function syntheticFrame(width: number, height: number) {
  const bgra = new Uint8Array(width * height * 4);
  for (let i = 0; i < bgra.length; i += 4) {
    bgra[i] = (i * 3) & 255;
    bgra[i + 1] = (i * 5) & 255;
    bgra[i + 2] = (i * 7) & 255;
    bgra[i + 3] = 255;
  }
  return { bgra, width, height };
}

function measure(rounds: number, fn: () => void) {
  const samples: number[] = [];
  for (let i = 0; i < rounds; i++) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  return spread(samples);
}

const fullFrame = syntheticFrame(WIDTH, HEIGHT);
const fastFrame = syntheticFrame(1152, 720);

const tileFull = measure(ROUNDS, () => {
  screenTiles({ ...fullFrame, bgra: fullFrame.bgra.slice() });
});
const tileFast = measure(ROUNDS, () => {
  screenTiles({ ...fastFrame, bgra: fastFrame.bgra.slice() });
});
const regionsFull = measure(ROUNDS, () => {
  replyRegions(fullFrame, { x: 0, y: 0, width: WIDTH, height: HEIGHT });
});
const regionsFast = measure(ROUNDS, () => {
  replyRegions(fastFrame, { x: 0, y: 0, width: 1152, height: 720 });
});

const fullPrompt = assistantPrompt({
  request: "Click search, type quarterly report, press return",
  source: "voice",
  update: null,
  recent: [],
  memory: "",
  result: "",
  front: "Google Chrome",
  control: true,
  screen: true,
  elapsedMs: 180,
  view: { busy: true, title: "", model: "", reply: null, marks: [], error: null, confirmation: null },
});
const [staticPrefix = "", stateDelta = ""] = fullPrompt.split(GLIDE_STATE_MARKER);
const promptSavingsPct = Math.round((1 - stateDelta.length / fullPrompt.length) * 100);

const verbosePlan = JSON.stringify({
  mode: "continue",
  actions: [
    { kind: "click", x: 512, y: 340 },
    { kind: "type", text: "quarterly report" },
    { kind: "key", name: "return" },
    { kind: "scroll", x: 512, y: 500, direction: "down", amount: 3 },
  ],
  summary: "Search quarterly report and scroll",
});
const compactPlan = JSON.stringify({
  mode: "continue",
  actions: [
    ["click", 512, 340],
    ["type", "quarterly report"],
    ["key", "return"],
    ["scroll", 512, 500, "down", 3],
  ],
  summary: "Search quarterly report and scroll",
});
const actionSavingsPct = Math.round((1 - compactPlan.length / verbosePlan.length) * 100);

const earlyStreamSamples: number[] = [];
for (let i = 0; i < ROUNDS; i++) {
  const start = performance.now();
  const early = new EarlyActions();
  const partial = compactPlan.slice(0, compactPlan.indexOf('["type"'));
  const snapshot = screenInkSnapshot(partial, (t) => t);
  const parsed = assistantPlan(snapshot, { width: 1000, height: 1000 });
  early.offer(parsed);
  const next = Effect.runSync(early.next());
  if (next?.from !== 0 || next.to !== 1) throw new Error("EarlyActions failed to trigger on partial stream.");
  earlyStreamSamples.push(performance.now() - start);
}

const localCommandStats = measure(ROUNDS, () => {
  localCommand("switch to tab 3", { answering: false, previous: null });
});

const summary = {
  pixelReductionPct: Math.round((1 - (1152 * 720) / (WIDTH * HEIGHT)) * 100),
  tileHashFullMedianMs: Number((tileFull?.median ?? 0).toFixed(2)),
  tileHashFastMedianMs: Number((tileFast?.median ?? 0).toFixed(2)),
  replyRegionsFullMedianMs: Number((regionsFull?.median ?? 0).toFixed(2)),
  replyRegionsFastMedianMs: Number((regionsFast?.median ?? 0).toFixed(2)),
  fullPromptBytes: fullPrompt.length,
  staticPrefixBytes: staticPrefix.length,
  followUpDeltaBytes: stateDelta.length,
  followUpPromptSavingsPct: promptSavingsPct,
  verboseActionBytes: verbosePlan.length,
  compactActionBytes: compactPlan.length,
  actionOutputSavingsPct: actionSavingsPct,
  earlyActionTriggerMedianMs: Number((spread(earlyStreamSamples)?.median ?? 0).toFixed(3)),
  localCommandMedianMs: Number((localCommandStats?.median ?? 0).toFixed(3)),
};

process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
