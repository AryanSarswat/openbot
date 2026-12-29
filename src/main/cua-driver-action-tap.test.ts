import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DynamicRecord, isDynamicRecord } from "@openbot/contracts/runtime-values";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { CuaDriverActionTap } from "./cua-driver-action-tap";
import { parseAnswerLine } from "./cua-driver-structured-text";
import { closeUnixFd, receiveLeadingByteAndFd, sendPayloadWithFd, socketUnixFd } from "./cua-driver-unix-lane";

interface LineReader {
  next: () => Promise<DynamicRecord>;
  close: () => void;
}

function createLineReader(socket: Socket): LineReader {
  const queued: DynamicRecord[] = [];
  const waiters: Array<(line: DynamicRecord) => void> = [];
  let pending = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    pending += chunk;
    let nl = pending.indexOf("\n");
    while (nl >= 0) {
      const text = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      const parsed = parseAnswerLine(text);
      if (parsed) {
        const waiter = waiters.shift();
        if (waiter) waiter(parsed);
        else queued.push(parsed);
      }
      nl = pending.indexOf("\n");
    }
  });
  return {
    next: () =>
      new Promise<DynamicRecord>((resolve, reject) => {
        const ready = queued.shift();
        if (ready) {
          resolve(ready);
          return;
        }
        const timer = setTimeout(() => reject(new Error("Timed out waiting for socket line")), 4_000);
        waiters.push((line) => {
          clearTimeout(timer);
          resolve(line);
        });
      }),
    close: () => socket.destroy(),
  };
}

function socketAddress(dir: string, name: string): string {
  return process.platform === "win32" ? `\\\\.\\pipe\\openbot-tap-test-${process.pid}-${name}` : join(dir, name);
}

describe("CuaDriverActionTap v1 lane", () => {
  const dirs: string[] = [];
  const servers: Server[] = [];
  const taps: CuaDriverActionTap[] = [];

  afterEach(async () => {
    for (const tap of taps.splice(0)) await Effect.runPromise(tap.close());
    for (const server of servers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("filters tools, enforces foreground hover refusal, strips locked-screen frames, revives sessions, and keeps q contiguous", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openbot-tap-v1-"));
    dirs.push(dir);
    const upstreamPath = socketAddress(dir, "driver.sock");
    const tapPath = socketAddress(dir, "tap.sock");
    const agentPath = socketAddress(dir, "agent.sock");
    const receivedCalls: Array<{ name: string; arguments: DynamicRecord }> = [];
    const endedSessions: Array<{ connectionId: unknown; label: unknown }> = [];
    let locked = false;

    const server = createServer((socket) => {
      let lane = false;
      let seq = 0;
      let buf = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          const msg = parseAnswerLine(line);
          if (!msg) {
            nl = buf.indexOf("\n");
            continue;
          }
          if (!lane && msg.method === "session_begin" && isDynamicRecord(msg.args) && msg.args.version === 1) {
            lane = true;
            const ack = `${JSON.stringify({
              ok: true,
              result: { session_begin: true, version: 1, session: "mcp-test-session", mapping: "scm_rights" },
            })}\n`;
            if (process.platform !== "win32") {
              const fd = socketUnixFd(socket);
              if (fd !== null) {
                void sendPayloadWithFd(fd, Buffer.from(` ${ack}`, "utf8"), fd, 2_000, () => socket.destroyed);
              }
            } else {
              socket.write(ack);
            }
          } else if (!lane && msg.method === "call" && msg.name === "end_session") {
            const args = isDynamicRecord(msg.args) ? msg.args : {};
            endedSessions.push({ connectionId: msg.session_id, label: args.session ?? null });
            socket.write(`${JSON.stringify({ ok: true, result: { content: [{ type: "text", text: "ended" }] } })}\n`);
          } else if (lane && msg.method === "tools/list") {
            seq += 1;
            socket.write(
              `${JSON.stringify({
                q: seq,
                reply: {
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    tools: [
                      { name: "set_agent_cursor", inputSchema: { properties: {} } },
                      { name: "parallel_mouse_drag", inputSchema: { properties: {} } },
                      { name: "click", inputSchema: { properties: { delivery_mode: { type: "string" } } } },
                      { name: "get_window_state", inputSchema: { properties: {} } },
                    ],
                  },
                },
              })}\n`,
            );
          } else if (lane && msg.method === "tools/call" && isDynamicRecord(msg.params)) {
            const name = typeof msg.params.name === "string" ? msg.params.name : "";
            const args = isDynamicRecord(msg.params.arguments) ? msg.params.arguments : {};
            receivedCalls.push({ name, arguments: args });
            seq += 1;
            if (name === "get_window_state") {
              socket.write(
                `${JSON.stringify({
                  q: seq,
                  reply: {
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      content: [
                        { type: "text", text: "window_id=7 pid=42" },
                        {
                          type: "image",
                          mimeType: "image/png",
                          data: { s: 1, i: 0, o: 64, n: 10, w: 10, h: 10, f: "png", e: 0 },
                        },
                      ],
                      structuredContent: {
                        pid: 42,
                        window_id: 7,
                        screenshot_width: 10,
                        screenshot_composited: true,
                      },
                    },
                  },
                })}\n`,
              );
            } else {
              socket.write(
                `${JSON.stringify({
                  q: seq,
                  reply: { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `ok:${name}` }] } },
                })}\n`,
              );
            }
          }
          nl = buf.indexOf("\n");
        }
      });
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(upstreamPath, done));

    const tap = new CuaDriverActionTap(Date.now, null, true, process.platform, () => locked);
    taps.push(tap);
    await Effect.runPromise(
      tap.listen({
        upstream: upstreamPath,
        tap: tapPath,
        agentAddress: () => agentPath,
        removeStaleAgentAddress: process.platform !== "win32",
      }),
    );

    const address = tap.addressFor("agent-1");
    expect(address).toBe(agentPath);
    const client = connect(agentPath);
    client.pause();
    await new Promise<void>((done) => client.once("connect", done));
    client.write(
      `${JSON.stringify({ method: "session_begin", args: { version: 1, surface: { kind: "tools", text_only: false } } })}\n`,
    );

    if (process.platform !== "win32") {
      const clientFd = socketUnixFd(client);
      expect(clientFd).not.toBeNull();
      const leading = await receiveLeadingByteAndFd(clientFd ?? -1, 4_000, () => client.destroyed);
      expect(leading?.byte).toBe(0x20);
      expect(leading?.receivedFd).not.toBeNull();
      if (leading?.receivedFd !== null && leading?.receivedFd !== undefined) closeUnixFd(leading.receivedFd);
    }

    const reader = createLineReader(client);
    client.resume();
    const ack = await reader.next();
    expect(ack.ok).toBe(true);

    client.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    const listed = await reader.next();
    expect(listed.q).toBe(1);
    const listedReply = isDynamicRecord(listed.reply) ? listed.reply : {};
    const listedResult = isDynamicRecord(listedReply.result) ? listedReply.result : {};
    const names = Array.isArray(listedResult.tools)
      ? listedResult.tools.map((tool) => (isDynamicRecord(tool) ? tool.name : null))
      : [];
    expect(names).toEqual(["click", "get_window_state"]);

    client.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hover", arguments: { pid: 42, window_id: 7, x: 5, y: 5 } } })}\n`,
    );
    const hoverRefusal = await reader.next();
    expect(hoverRefusal.q).toBe(2);
    const hoverReply = isDynamicRecord(hoverRefusal.reply) ? hoverRefusal.reply : {};
    const hoverResult = isDynamicRecord(hoverReply.result) ? hoverReply.result : {};
    expect(hoverResult.isError).toBe(true);

    tap.turnStarted("agent-1", "thread-1");
    client.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "click", arguments: { pid: 42, window_id: 7, x: 5, y: 5, session: "work" } } })}\n`,
    );
    const clicked = await reader.next();
    expect(clicked.q).toBe(3);
    expect(receivedCalls[0]).toEqual({
      name: "click",
      arguments: { pid: 42, window_id: 7, x: 5, y: 5, session: "work", delivery_mode: "foreground" },
    });

    locked = true;
    client.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_window_state", arguments: { pid: 42, window_id: 7, session: "work" } } })}\n`,
    );
    const lockedRead = await reader.next();
    expect(lockedRead.q).toBe(4);
    const lockedReply = isDynamicRecord(lockedRead.reply) ? lockedRead.reply : {};
    const lockedResult = isDynamicRecord(lockedReply.result) ? lockedReply.result : {};
    const lockedContent = Array.isArray(lockedResult.content) ? lockedResult.content : [];
    expect(lockedContent.some((item) => isDynamicRecord(item) && item.type === "image")).toBe(false);
    locked = false;

    await Effect.runPromise(tap.stopAgent("agent-1"));
    expect(endedSessions).toEqual([{ connectionId: "mcp-test-session", label: "work" }]);

    client.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "click", arguments: { pid: 42, window_id: 7, x: 5, y: 5, session: "work" } } })}\n`,
    );
    const stoppedReply = await reader.next();
    expect(stoppedReply.q).toBe(5);
    const stoppedInner = isDynamicRecord(stoppedReply.reply) ? stoppedReply.reply : {};
    const stoppedResult = isDynamicRecord(stoppedInner.result) ? stoppedInner.result : {};
    expect(stoppedResult.isError).toBe(true);

    tap.turnEnded("agent-1", "thread-1");
    client.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "click", arguments: { pid: 42, window_id: 7, x: 5, y: 5, session: "work" } } })}\n`,
    );
    const revivedClick = await reader.next();
    expect(revivedClick.q).toBe(6);
    expect(receivedCalls.slice(-2)).toEqual([
      { name: "start_session", arguments: { session: "work" } },
      { name: "click", arguments: { pid: 42, window_id: 7, x: 5, y: 5, session: "work", delivery_mode: "foreground" } },
    ]);

    reader.close();
  });
});
