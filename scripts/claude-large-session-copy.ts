import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { forkSession } from "@anthropic-ai/claude-agent-sdk";
import type { DynamicRecord } from "@openbot/contracts/runtime-values";
import { readTranscriptLines } from "../src/backend/claude-history";
import {
  appendClaudeCompaction,
  claudeCompactionCutPoint,
  claudeCopyEntries,
  claudePreparedCompactionTail,
  readClaudeTranscriptOutline,
  writeClaudeCopy,
} from "../src/backend/claude-prepared-compaction";

const MEGABYTE = 1024 * 1024;
const TOOL_CALLS = 160;
const { signal } = new AbortController();
const directory = process.argv[2];
assert.ok(directory, "Give the folder for the session files.");

const sessionId = randomUUID();
const file = join(directory, `${sessionId}.jsonl`);
const copyFile = join(directory, "copy.jsonl");
const tailFile = join(directory, "tail.jsonl");
const picture = "iVBORw0KGgo".repeat(MEGABYTE / 11);

function writeSession(): void {
  const handle = openSync(file, "wx");
  let parentUuid: string | null = null;
  const save = (
    role: "assistant" | "user",
    content: DynamicRecord[],
    stopReason: string | null,
    extra: DynamicRecord = {},
  ) => {
    const uuid = randomUUID();
    const message = { role, id: uuid, stop_reason: stopReason, content };
    writeSync(
      handle,
      `${JSON.stringify({ parentUuid, isSidechain: false, type: role, message, uuid, sessionId, ...extra })}\n`,
    );
    parentUuid = uuid;
  };
  for (let index = 0; index < TOOL_CALLS; index += 1) {
    const id = `toolu_${index}`;
    const data = `${index}:${picture}`;
    save("assistant", [{ type: "tool_use", id, name: "Read", input: {} }], "tool_use");
    save("user", [{ type: "tool_result", tool_use_id: id, content: [{ type: "image", source: { data } }] }], null, {
      toolUseResult: { file: { base64: data } },
    });
    save("assistant", [{ type: "text", text: `Answer ${index}` }], "end_turn");
  }
  closeSync(handle);
}

async function contentDigest(path: string, skipped = 0) {
  const digest = createHash("sha256");
  let entries = 0;
  for await (const { line } of readTranscriptLines(path, signal, 0, statSync(path).size)) {
    const { message, toolUseResult } = JSON.parse(line);
    if (!message) continue;
    entries += 1;
    if (entries > skipped) digest.update(JSON.stringify([message, toolUseResult]));
  }
  return digest.digest("hex");
}

writeSession();
const source = await readClaudeTranscriptOutline(file, signal, 0, true);
assert.ok(source);
const cut = claudeCompactionCutPoint(source.entries);
assert.ok(cut);
await forkSession(sessionId, {
  upToMessageId: cut,
  title: "Large session",
  sessionStore: {
    load: async () => source.entries.map((entry) => ({ ...entry, type: String(entry.type) })),
    append: async (_key, entries) =>
      writeClaudeCopy(copyFile, source, claudeCopyEntries(entries, source.entries, cut).entries, signal),
  },
});
assert.equal(await contentDigest(copyFile), await contentDigest(file), "The copy changed message content.");

const tailCut = source.entries[2]?.uuid;
assert.ok(typeof tailCut === "string");
closeSync(openSync(tailFile, "wx"));
const copy = { head: randomUUID(), lastPrompt: false, endsWithNewline: true, stats: statSync(tailFile) };
const tail = claudePreparedCompactionTail({
  sourceFromCut: source.entries.slice(2),
  copy,
  sourceSessionId: sessionId,
  copySessionId: randomUUID(),
  cutPoint: tailCut,
  newUuid: randomUUID,
});
assert.ok(tail);
assert.equal(await appendClaudeCompaction(tailFile, copy, source, tail, signal), true);
assert.equal(
  await contentDigest(tailFile),
  await contentDigest(file, source.entries.length - tail.length),
  "The messages after the copy point changed.",
);

process.stdout.write(
  JSON.stringify({ entries: source.entries.length, sessionBytes: statSync(file).size, tailEntries: tail.length }),
);
