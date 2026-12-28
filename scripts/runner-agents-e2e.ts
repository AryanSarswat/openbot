import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_PROVIDERS, isAgentRuntimeSnapshot } from "@openbot/contracts/ipc";
import { sourceText } from "@openbot/i18n/source";
import { Effect } from "effect";
import type { AgentService } from "../src/backend/agent-service";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { StoredStateFailure } from "../src/backend/stored-state-effects";
import { readJsonLines } from "./complete-lines";
import { fakeCodexProgram } from "./provider-fakes/codex-app-server";
import { idleAgentBrowser } from "./provider-fakes/host";
import { check, newLink, RUNNER_ID, report, runnerWorld, setLink, until } from "./runner-e2e-world";
import { waitFor, waitForIdle } from "./wait-for";

const realTimeout = globalThis.setTimeout;
const PERSON = { id: "local", name: "Alex" };
const MEMBER = { id: "member-remote", name: "Sam" };

const LIMIT = { message: "You've hit your usage limit. Try again later.", codexErrorInfo: "usageLimitExceeded" };
const SIGN_IN = { message: "401 Unauthorized", codexErrorInfo: "unauthorized" };
const BROKEN = { message: "The server had an error.", codexErrorInfo: "internalServerError" };
const BACKUP = "gpt-6-terra";

const program = (root: string) =>
  fakeCodexProgram({
    models: [
      { model: "gpt-6-luna", displayName: "GPT-6 Luna" },
      { model: BACKUP, displayName: "GPT-6 Terra" },
    ],
    logPath: join(root, "codex.jsonl"),
    setup: `
const fs = require("node:fs");
threads = process.pid * 1000;
turns = process.pid * 1000;
const onRunner = process.cwd().includes("/Runner/");
log({ pid: process.pid, cwd: process.cwd() });
const whenReleased = (step, run) => {
  if (fs.existsSync(${JSON.stringify(root)} + "/release-" + step)) return run();
  setTimeout(() => whenReleased(step, run), 15);
};`,
    onMessage: `if (message.method && message.id !== undefined) log({ method: message.method, pid: process.pid });`,
    cases: `
    case "account/read": return reply(message, !onRunner && fs.existsSync(${JSON.stringify(root)} + "/signed-out") ? { account: null, requiresOpenaiAuth: true } : { account: { type: "chatgpt", email: "codex@example.com" } });
    case "thread/compact/start": return reply(message, {});
    case "turn/steer": return reply(message, { turnId: params.expectedTurnId });
    case "turn/start": {
      const text = inputText(message);
      const turnId = startTurn(message);
      const step = [...text.matchAll(/STEP:([a-z0-9-]+)/g)].at(-1)?.[1] ?? "none";
      log({ step, pid: process.pid, model: params.model });
      const place = onRunner ? "runner" : "home";
      const error = fs.existsSync(${JSON.stringify(root)} + "/limit-" + place) ? ${JSON.stringify(LIMIT)} : fs.existsSync(${JSON.stringify(root)} + "/refused-" + place) ? ${JSON.stringify(SIGN_IN)} : fs.existsSync(${JSON.stringify(root)} + "/broken-" + place) ? ${JSON.stringify(BROKEN)} : null;
      if (error) {
        write({ method: "error", params: { threadId: params.threadId, turnId, error, willRetry: false } });
        return write({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: turnId, status: "failed", error } } });
      }
      if (step.startsWith("held-")) return whenReleased(step, () => finish(params.threadId, turnId, "Result of " + step));
      if (step.startsWith("tell-")) return callTool(params.threadId, turnId, "send_message", { recipientAgentIds: [fs.readFileSync(${JSON.stringify(root)} + "/owner", "utf8")], text: "STEP:steered", expectsReply: false });
      if (step.startsWith("files-")) return callTool(params.threadId, turnId, "read_agent", { agentId: fs.readFileSync(${JSON.stringify(root)} + "/owner", "utf8"), path: "plan.md" });
      return setTimeout(() => finish(params.threadId, turnId), 20);
    }`,
  });

interface FakeEntry {
  readonly pid?: number;
  readonly cwd?: string;
  readonly method?: string;
  readonly step?: string;
  readonly model?: string;
  readonly result?: { readonly success: boolean; readonly contentItems: readonly { readonly text: string }[] };
}

const open = new Set<() => Promise<void>>();

function closing(close: () => Promise<void>): () => Promise<void> {
  const once = async () => {
    if (open.delete(once)) await close();
  };
  open.add(once);
  return once;
}

async function newWorld(name: string, beforeCli?: () => Promise<void>) {
  const world = await runnerWorld(name, {
    enabled: () => true,
    role: () => "owner",
    program,
    ...(beforeCli ? { beforeCli } : {}),
  });
  const userHome = join(world.root, "home");
  process.env.HOME = userHome;
  process.env.CODEX_HOME = join(userHome, ".codex");
  process.env.OPENBOT_CODEX_PATH = world.cli;
  mkdirSync(process.env.CODEX_HOME, { recursive: true });
  const [{ AgentService: Service }, { AgentStore }, { MailboxStore }, { OpenBotDatabase }] = await Promise.all([
    import("../src/backend/agent-service"),
    import("../src/backend/agent-store"),
    import("../src/backend/mailbox-store"),
    import("../src/backend/openbot-database"),
  ]);
  const hidden: { agentId: string | null } = { agentId: null };
  const openHome = async (failingRequeues = 0) => {
    const link = newLink();
    const { service: runners } = await world.home(link);
    const database = new OpenBotDatabase(world.homeData);
    const store = new AgentStore(world.homeData, userHome, database);
    const mailbox = new MailboxStore(world.homeData, store.sharedRoot, store.database);
    const requeue = mailbox.requeueForRun;
    let failures = failingRequeues;
    mailbox.requeueForRun = (ids) => {
      if (failures === 0) return requeue(ids);
      failures -= 1;
      return Effect.fail(new StoredStateFailure({ cause: new Error("The disk is full.") }));
    };
    const agents = new Service({
      store,
      mailbox,
      runners,
      credentials: {
        apiKey: () => null,
        customProviders: () => [],
        mcpServers: () => [],
        agentEnvironment: () => ({ OPENBOT_TEST_ACCOUNT: "connected" }),
        runners,
      },
      browser: idleAgentBrowser,
      preferredProvider: "codex",
      offProviders: AGENT_PROVIDERS.filter((provider) => provider !== "codex"),
      timezone: () => "UTC",
      personCanAdminister: (personId) => personId === PERSON.id,
      channelRemotePerson: (personId) => personId === MEMBER.id,
      channelPersonAgentLevel: (personId, agentId) =>
        personId === MEMBER.id && agentId === hidden.agentId ? "none" : "chat",
    });
    await runCauseEffect(agents.initialize());
    await runCauseEffect(runners.states());
    const close = closing(async () => {
      await runCauseEffect(agents.stop());
      database.close();
    });
    return { link, runners, agents, close };
  };
  const log = () => readJsonLines<FakeEntry>(join(world.root, "codex.jsonl"));
  return {
    ...world,
    close: closing(world.close),
    hidden,
    openHome,
    log,
    set: (flag: string) => writeFileSync(join(world.root, flag), ""),
    clear: (flag: string) => rmSync(join(world.root, flag)),
    release: (step: string) => writeFileSync(join(world.root, `release-${step}`), ""),
    starts: (step: string) => log().filter((entry) => entry.step === step),
    results: () => log().flatMap((entry) => (entry.result ? [entry.result] : [])),
  };
}
type World = Awaited<ReturnType<typeof newWorld>>;

async function createAgent(agents: AgentService, name: string) {
  const agent = await runCauseEffect(
    agents.createAgent({
      name,
      description: `${name} helps with tests.`,
      avatarSeed: name.toLowerCase(),
      avatarHue: null,
      initialMessage: "Hello.",
    }),
  );
  await waitForIdle(agents, agent.id);
  return agent;
}

const send = (agents: AgentService, agentId: string, text: string, taskId?: string, sender = PERSON) =>
  runCauseEffect(agents.sendMessage({ agentId, text, ...(taskId ? { taskId } : {}) }, sender));
const says = (messages: readonly { readonly text: string }[], text: string) =>
  messages.some((message) => message.text === text);
const chatSays = (agents: AgentService, agentId: string, text: string) =>
  waitFor(`the chat to say ${text}`, async () =>
    says((await runCauseEffect(agents.readConversation(agentId))).messages, text),
  );
const taskSays = (agents: AgentService, agentId: string, taskId: string, text: string) =>
  waitFor(`the side chat to say ${text}`, () => says(agents.readTask(agentId, taskId).messages, text));
const processOn = (world: World, place: "home" | "runner", step: string) => {
  const pids = new Set(world.starts(step).map((entry) => entry.pid));
  const entry = world
    .log()
    .find((started) => started.cwd !== undefined && started.pid !== undefined && pids.has(started.pid));
  if (!entry?.pid || entry.cwd?.includes("/Runner/") !== (place === "runner"))
    throw new Error(`${step} does not run on the ${place}.`);
  return entry.pid;
};

async function choose(agents: AgentService, agentId: string, taskId: string | null, runnerId: string | null) {
  await waitForIdle(agents, agentId);
  await waitFor("the agent to have no work", () =>
    runCauseEffect(agents.chooseRunner({ agentId, taskId, target: "chat", runnerId })).then(
      () => true,
      () => false,
    ),
  );
}

async function sideChat(agents: AgentService, agentId: string) {
  const task = await runCauseEffect(agents.startTask({ agentId, text: "STEP:none" }, PERSON));
  await taskSays(agents, agentId, task.id, "Done.");
  return task.id;
}

async function lostProcess(place: "home" | "runner"): Promise<void> {
  const other = place === "home" ? "runner" : "home";
  const world = await newWorld(`agents-lost-${place}`);
  const { agents, close } = await world.openHome();
  const agent = await createAgent(agents, "Ada");
  const taskId = await sideChat(agents, agent.id);
  await choose(agents, agent.id, place === "runner" ? null : taskId, RUNNER_ID);
  await send(agents, agent.id, "STEP:held-main");
  await send(agents, agent.id, "STEP:held-side", taskId);
  await waitFor("both turns", () => world.starts("held-main").length === 1 && world.starts("held-side").length === 1);
  processOn(world, other, "held-side");
  process.kill(processOn(world, place, "held-main"), "SIGKILL");
  await waitForIdle(agents, agent.id);
  await send(agents, agent.id, "STEP:held-after");
  world.release("held-after");
  await chatSays(agents, agent.id, "Result of held-after");
  check(`${place}: the chat of the lost process works again`, true);
  world.release("held-side");
  await taskSays(agents, agent.id, taskId, "Result of held-side");
  check(`${place}: the chat on the other computer keeps its turn`, world.starts("held-side").length === 1);
  await close();
  await world.close();
}

async function changeDuringStart(): Promise<void> {
  const held: (() => void)[] = [];
  let holds = false;
  const world = await newWorld("agents-start", () =>
    holds
      ? new Promise<void>((done) => {
          held.push(done);
        })
      : Promise.resolve(),
  );
  const { agents, close } = await world.openHome();
  const agent = await createAgent(agents, "Ada");
  await choose(agents, agent.id, null, RUNNER_ID);
  holds = true;
  await send(agents, agent.id, "STEP:held-start");
  await waitFor("the start on the runner", () => held.length > 0);
  const refused = await runCauseEffect(
    agents.chooseRunner({ agentId: agent.id, taskId: null, target: "chat", runnerId: null }),
  ).then(
    () => "",
    (error: unknown) => String(error),
  );
  check("the computer does not change during a start", refused.includes(sourceText("error.runner.chatBusy")), refused);
  holds = false;
  for (const done of held) done();
  world.release("held-start");
  await chatSays(agents, agent.id, "Result of held-start");
  processOn(world, "runner", "held-start");
  await close();
  await world.close();
}

async function memberAccess(): Promise<void> {
  const world = await newWorld("agents-access");
  const { agents, close } = await world.openHome();
  const reader = await createAgent(agents, "Reader");
  const secret = await createAgent(agents, "Secret");
  world.hidden.agentId = secret.id;
  writeFileSync(join(world.root, "owner"), secret.id);
  mkdirSync(secret.workspacePath, { recursive: true });
  writeFileSync(join(secret.workspacePath, "plan.md"), "private plan");
  const read = async (sender: typeof PERSON) => {
    const before = world.results().length;
    await send(agents, reader.id, `STEP:files-${sender.id}`, undefined, sender);
    return waitFor("the tool result", () => world.results()[before]);
  };
  const member = await read(MEMBER);
  await waitForIdle(agents, reader.id);
  check(
    "a member gets no files of an agent that they cannot use",
    !member.success && !JSON.stringify(member).includes("plan.md"),
    member,
  );
  const person = await read(PERSON);
  check("the owner gets them", person.success && JSON.stringify(person).includes("plan.md"), person);
  await waitForIdle(agents, reader.id);
  await close();
  await world.close();
}

async function homeRestart(): Promise<void> {
  const world = await newWorld("agents-restart");
  const first = await world.openHome();
  const agent = await createAgent(first.agents, "Ada");
  const taskId = await sideChat(first.agents, agent.id);
  await choose(first.agents, agent.id, taskId, RUNNER_ID);
  await choose(first.agents, agent.id, null, RUNNER_ID);
  await send(first.agents, agent.id, "STEP:held-main");
  await send(first.agents, agent.id, "STEP:held-side", taskId);
  await waitFor("both turns", () => world.starts("held-main").length === 1 && world.starts("held-side").length === 1);
  await first.close();
  setLink(first.link, false);
  const second = await world.openHome(1);
  const moved = await runCauseEffect(
    second.agents.chooseRunner({ agentId: agent.id, taskId: null, target: "chat", runnerId: null }),
  ).then(
    () => "",
    (error: unknown) => String(error),
  );
  check(
    "the computer does not change while a run continues after a restart",
    moved.includes(sourceText("error.runner.chatBusy")),
    moved,
  );
  world.release("held-main");
  await chatSays(second.agents, agent.id, "Result of held-main");
  world.release("held-side");
  await taskSays(second.agents, agent.id, taskId, "Result of held-side");
  check(
    "each message reaches the CLI one time after a restart and a failed save",
    world.starts("held-main").length === 1 && world.starts("held-side").length === 1,
    [world.starts("held-main").length, world.starts("held-side").length],
  );
  await send(second.agents, agent.id, "STEP:held-next");
  world.release("held-next");
  await chatSays(second.agents, agent.id, "Result of held-next");
  check("the next message works", true);
  await second.close();
  await world.close();
}

function endProcess(agents: AgentService, pid: number): Promise<void> {
  return new Promise((done) => {
    const heard = (event: object) => {
      if (!JSON.stringify(event).includes("codex_exited")) return;
      agents.off("event", heard);
      done();
    };
    agents.on("event", heard);
    process.kill(pid, "SIGKILL");
  });
}

async function runnerChat(): Promise<void> {
  const world = await newWorld("agents-chat");
  const { agents, link, close } = await world.openHome();
  const agent = await createAgent(agents, "Ada");
  await choose(agents, agent.id, null, RUNNER_ID);
  const requests = (method: string) => world.log().filter((entry) => entry.method === method);
  await send(agents, agent.id, "STEP:none");
  await waitForIdle(agents, agent.id);
  const homePid = world.log().find((entry) => entry.cwd && !entry.cwd.includes("/Runner/"))?.pid;
  check(
    "a chat that moves to a runner closes its session at home",
    requests("thread/unsubscribe").some((entry) => entry.pid === homePid),
    requests("thread/unsubscribe"),
  );
  const sessions = requests("thread/start").length;
  await send(agents, agent.id, "STEP:none");
  await waitForIdle(agents, agent.id);
  check("a chat on a runner keeps its session", requests("thread/start").length === sessions);

  await send(agents, agent.id, "STEP:held-steer");
  await waitFor("the turn", () => world.starts("held-steer").length === 1);
  const runnerPid = processOn(world, "runner", "held-steer");
  await send(agents, agent.id, "Also this.");
  await waitFor("the message in the turn", () => requests("turn/steer").length === 1);
  check(
    "a message for a running turn goes to the runner",
    requests("turn/steer").every((entry) => entry.pid === runnerPid),
    requests("turn/steer"),
  );
  world.release("held-steer");
  await waitForIdle(agents, agent.id);

  await endProcess(agents, runnerPid);
  await runCauseEffect(agents.compactAgentContext(agent.id));
  const compacts = await waitFor("the compaction", () => {
    const found = requests("thread/compact/start");
    return found.length > 0 && found;
  });
  const homePids = new Set(
    world.log().flatMap((entry) => (entry.cwd && !entry.cwd.includes("/Runner/") ? [entry.pid] : [])),
  );
  check(
    "a manual compaction starts on the runner",
    compacts.every((entry) => !homePids.has(entry.pid)),
    compacts,
  );
  setLink(link, false);
  await close();
  await world.close();
}

async function signedOutHome(): Promise<void> {
  const world = await newWorld("agents-signed-out");
  const first = await world.openHome();
  const agent = await createAgent(first.agents, "Ada");
  await choose(first.agents, agent.id, null, RUNNER_ID);
  await first.close();
  writeFileSync(join(world.root, "signed-out"), "");
  const { agents, link, close } = await world.openHome();
  world.release("held-signed-out");
  await send(agents, agent.id, "STEP:held-signed-out");
  await chatSays(agents, agent.id, "Result of held-signed-out");
  check("a runner works when home is signed out", processOn(world, "runner", "held-signed-out") > 0);
  await waitForIdle(agents, agent.id);
  await endProcess(agents, processOn(world, "runner", "held-signed-out"));
  setLink(link, false);
  await send(agents, agent.id, "STEP:held-offline");
  const failed = await waitFor("the message to fail", () =>
    agents.listQueue(agent.id).deliveries.find((delivery) => delivery.status === "failed"),
  );
  check("an offline runner shows its error", (failed.error ?? "").includes("offline"), failed.error);
  await close();
  await world.close();
}

const withBackup = (agents: AgentService, agentId: string) =>
  runCauseEffect(
    agents.updateAgent({
      agentId,
      backupModels: { automatic: true, order: [{ provider: "codex", model: BACKUP }] },
    }),
  );
const failedDelivery = (agents: AgentService, agentId: string) =>
  waitFor("the message to fail", () =>
    agents.listQueue(agentId).deliveries.find((delivery) => delivery.status === "failed"),
  );

async function limits(): Promise<void> {
  const long: (() => void)[] = [];
  globalThis.setTimeout = Object.assign((run: () => void, ms?: number) => {
    if ((ms ?? 0) > 60_000) long.push(run);
    return realTimeout(run, ms);
  }, realTimeout);
  const world = await newWorld("agents-limits");
  const { agents, close } = await world.openHome();
  const local = await createAgent(agents, "Local");
  const remote = await createAgent(agents, "Remote");
  await choose(agents, remote.id, null, RUNNER_ID);
  await withBackup(agents, remote.id);
  const own = await runCauseEffect(
    agents.startTask(
      {
        agentId: remote.id,
        text: "STEP:none",
        model: { provider: "codex", model: "gpt-6-luna", reasoningEffort: "medium" },
      },
      PERSON,
    ),
  );
  await taskSays(agents, remote.id, own.id, "Done.");
  await choose(agents, remote.id, own.id, RUNNER_ID);
  world.set("limit-home");
  await send(agents, local.id, "STEP:limited");
  await waitFor("the limit at home", () => world.starts("limited").length > 0);
  await waitFor("the message to wait", () =>
    agents.listQueue(local.id).deliveries.some((delivery) => delivery.status === "queued"),
  );
  world.release("held-free");
  await send(agents, remote.id, "STEP:none");
  await waitForIdle(agents, remote.id);
  await send(agents, remote.id, "STEP:held-free");
  await chatSays(agents, remote.id, "Result of held-free");
  processOn(world, "runner", "held-free");
  const model = agents.listAgents().find((agent) => agent.id === remote.id)?.model;
  check(
    "a limit at home does not change the model of an agent on a runner",
    model === "gpt-6-luna" && world.starts("held-free")[0]?.model === "gpt-6-luna",
    [model, world.starts("held-free")],
  );
  await waitForIdle(agents, remote.id);
  world.release("held-own");
  await send(agents, remote.id, "STEP:held-own", own.id);
  await taskSays(agents, remote.id, own.id, "Result of held-own");
  processOn(world, "runner", "held-own");
  check(
    "a limit at home does not change the model of a side chat on a runner",
    world.starts("held-own")[0]?.model === "gpt-6-luna",
    world.starts("held-own"),
  );
  await waitForIdle(agents, remote.id);

  const limited = () => agents.getRuntimeSnapshot().usageLimits?.map(({ agentId }) => agentId) ?? [];
  check(
    "a limit at home does not show on the agent of a runner",
    limited().includes(local.id) && !limited().includes(remote.id),
    limited(),
  );
  const foreign = await runCauseEffect(
    agents.chooseRunner({ agentId: local.id, taskId: own.id, target: "chat", runnerId: null }),
  ).then(
    () => "",
    (error: unknown) => String(error),
  );
  check(
    "a side chat of another agent cannot be read or changed",
    foreign.includes(sourceText("error.backend.threadNotFound")) && agents.runnerThreadId(local.id, own.id) === null,
    foreign,
  );
  world.set("limit-runner");
  long.length = 0;
  await send(agents, remote.id, "STEP:held-later");
  await waitFor("the limit on the runner", () => world.starts("held-later").length > 0);
  await waitFor("the message to wait", () =>
    agents.listQueue(remote.id).deliveries.some((delivery) => delivery.status === "queued"),
  );
  await new Promise<void>((done) => realTimeout(done, 500));
  check(
    "a message waits at the limit of the runner",
    world.starts("held-later").length === 1,
    world.starts("held-later"),
  );
  check("a limit of a runner shows on its agent", limited().includes(remote.id), limited());
  check(
    "a limit of a runner is not in the state that the clients read",
    isAgentRuntimeSnapshot(agents.getRuntimeSnapshot()) &&
      !JSON.stringify(agents.getRuntimeSnapshot()).includes("runner:"),
  );
  await send(agents, remote.id, "STEP:held-again");
  check(
    "a new message tries the runner again",
    await until(() => world.starts("held-again").length === 1),
    world.starts("held-again"),
  );
  await waitFor("the messages to wait", () =>
    agents.listQueue(remote.id).deliveries.some((delivery) => delivery.status === "queued"),
  );
  world.clear("limit-runner");
  world.release("held-again");
  for (const wake of [...long]) wake();
  await chatSays(agents, remote.id, "Result of held-again");
  check("it runs when the limit ends", world.starts("held-again").length === 2, world.starts("held-again"));
  await waitForIdle(agents, remote.id);

  await close();
  await world.close();
}

async function homeThread(): Promise<void> {
  const world = await newWorld("agents-home-thread");
  const { agents, close } = await world.openHome();
  const agent = await createAgent(agents, "Ada");
  const taskId = await sideChat(agents, agent.id);
  await choose(agents, agent.id, null, RUNNER_ID);
  await withBackup(agents, agent.id);
  world.set("broken-home");
  await send(agents, agent.id, "STEP:broken", taskId);
  await waitFor("the failure at home", () => world.starts("broken").length > 0);
  const chat = () => agents.listTasks(agent.id).tasks.find((task) => task.id === taskId);
  const failed = await until(() => chat()?.error !== null && chat()?.queue?.length === 0, 15_000);
  check("a side chat at home fails normally when the agent works on a runner", failed, chat());
  await close();
  await world.close();
}

async function stopAllSignedOut(): Promise<void> {
  const world = await newWorld("agents-stop-all");
  const first = await world.openHome();
  const agent = await createAgent(first.agents, "Ada");
  await choose(first.agents, agent.id, null, RUNNER_ID);
  await first.close();
  world.set("signed-out");
  const { agents, close } = await world.openHome();
  await send(agents, agent.id, "STEP:held-stop");
  await waitFor("the turn", () => world.starts("held-stop").length === 1);
  await waitFor("the turn to be saved", () =>
    agents.listQueue(agent.id).deliveries.some((delivery) => delivery.status === "running"),
  );
  await runCauseEffect(agents.interruptAll());
  const stops = world.log().filter((entry) => entry.method === "turn/interrupt");
  check("Stop all stops a turn on a runner when home is signed out", stops.length === 1, stops);
  await close();
  await world.close();
}

async function signedOutChannel(): Promise<void> {
  const world = await newWorld("agents-channel");
  const first = await world.openHome();
  const agent = await createAgent(first.agents, "Ada");
  await waitFor("the agent to have no work", () =>
    runCauseEffect(
      first.agents.chooseRunner({ agentId: agent.id, taskId: null, target: "agent", runnerId: RUNNER_ID }),
    ).then(
      () => true,
      () => false,
    ),
  );
  const channelId = randomUUID();
  const command = (input: Parameters<typeof first.agents.channels.command>[0]) =>
    runCauseEffect(first.agents.channels.command(input, PERSON));
  await command({
    type: "save",
    operationId: randomUUID(),
    channelId,
    draft: {
      name: "work",
      title: "",
      instructions: "Answer each request.",
      members: [{ agentId: agent.id }],
      leadAgentId: agent.id,
    },
  });
  await command({
    type: "send",
    operationId: randomUUID(),
    channelId,
    text: "STEP:held-channel",
    recipientAgentId: agent.id,
    replyToMessageId: null,
    attachmentDraftIds: [],
  });
  await waitFor("the channel turn", () => world.starts("held-channel").length === 1);
  processOn(world, "runner", "held-channel");
  await first.close();
  setLink(first.link, false);
  world.set("signed-out");
  const { agents, close } = await world.openHome();
  world.release("held-channel");
  const states = () => agents.channels.store.tasks(channelId).map((task) => task.state);
  const settled = await until(() => states().every((state) => state !== "running" && state !== "queued"), 25_000);
  check("a channel turn on a runner ends after a restart with no home sign-in", settled, states());
  await close();
  await world.close();
}

async function homeUpdate(): Promise<void> {
  const world = await newWorld("agents-update");
  const { agents, close } = await world.openHome();
  const agent = await createAgent(agents, "Ada");
  await choose(agents, agent.id, null, RUNNER_ID);
  await send(agents, agent.id, "STEP:held-update");
  await waitFor("the turn", () => world.starts("held-update").length === 1);
  let installs = false;
  const updating = runCauseEffect(
    agents.updateProviderCli(
      "codex",
      () =>
        Effect.sync(() => {
          installs = true;
          return world.cli;
        }),
      new AbortController().signal,
      () => undefined,
    ),
  ).catch(() => undefined);
  check("an update of the home CLI does not wait for a turn on a runner", await until(() => installs, 8_000));
  world.release("held-update");
  await chatSays(agents, agent.id, "Result of held-update");
  check("the turn on the runner continues", world.starts("held-update").length === 1);
  await updating;
  await close();
  await world.close();
}

async function steeredTeammate(): Promise<void> {
  const world = await newWorld("agents-steered");
  const first = await world.openHome();
  const ada = await createAgent(first.agents, "Ada");
  const bob = await createAgent(first.agents, "Bob");
  writeFileSync(join(world.root, "owner"), ada.id);
  await choose(first.agents, ada.id, null, RUNNER_ID);
  await send(first.agents, ada.id, "STEP:held-long");
  await waitFor("the turn", () => world.starts("held-long").length === 1);
  await send(first.agents, bob.id, "STEP:tell-ada");
  const steers = () => world.log().filter((entry) => entry.method === "turn/steer").length;
  const queued = await waitFor("the message of the teammate", () =>
    first.agents.listQueue(ada.id).deliveries.find((delivery) => delivery.status === "queued"),
  );
  const running = await waitFor(
    "the running turn",
    () => first.agents.listQueue(ada.id).deliveries.find((delivery) => delivery.status === "running")?.turnId,
  );
  await runCauseEffect(
    first.agents.steerQueuedMessage({ agentId: ada.id, deliveryId: queued.id, expectedTurnId: running }),
  );
  await waitFor("the message of the teammate in the turn", () => steers() === 1);
  await waitFor("the steer to be saved", () =>
    first.agents
      .listQueue(ada.id)
      .deliveries.some((delivery) => delivery.id === queued.id && delivery.status === "running"),
  );
  await waitForIdle(first.agents, bob.id);
  await first.close();
  setLink(first.link, false);
  const second = await world.openHome();
  world.release("held-long");
  await chatSays(second.agents, ada.id, "Result of held-long");
  await waitForIdle(second.agents, ada.id);
  check(
    "a teammate message in a turn reaches the CLI one time after a restart",
    world.starts("steered").length === 0 && world.starts("held-long").length === 1 && steers() === 1,
    [world.starts("steered").length, world.starts("held-long").length, steers()],
  );
  await second.close();
  await world.close();
}

async function failures(): Promise<void> {
  const world = await newWorld("agents-failures");
  const first = await world.openHome();
  const agent = await createAgent(first.agents, "Ada");
  await choose(first.agents, agent.id, null, RUNNER_ID);
  await withBackup(first.agents, agent.id);
  setLink(first.link, false);
  await send(first.agents, agent.id, "STEP:offline");
  const offline = await failedDelivery(first.agents, agent.id);
  check("a start that fails on a runner fails with a backup too", (offline.error ?? "").includes("offline"), offline);
  await first.close();

  world.set("signed-out");
  world.set("refused-runner");
  const { agents, close } = await world.openHome();
  await send(agents, agent.id, "STEP:refused");
  const refused = await waitFor("the message to fail", () =>
    agents
      .listQueue(agent.id)
      .deliveries.find((delivery) => delivery.status === "failed" && delivery.id !== offline.id),
  );
  check("a refused sign-in of the runner fails and does not repeat", world.starts("refused").length <= 2, [
    refused,
    world.starts("refused").length,
  ]);
  await close();
  await world.close();
}

const scenarios = {
  limits,
  steeredTeammate,
  homeThread,
  signedOutChannel,
  homeUpdate,
  stopAllSignedOut,
  failures,
  runnerChat,
  signedOutHome,
  lostAtHome: () => lostProcess("home"),
  lostOnRunner: () => lostProcess("runner"),
  changeDuringStart,
  memberAccess,
  homeRestart,
};
const chosen = process.argv[2];
for (const [name, scenario] of Object.entries(scenarios))
  if (chosen === undefined || chosen === name) {
    await scenario()
      .catch((error: unknown) => check(`${name} finishes`, false, String(error)))
      .finally(() => {
        globalThis.setTimeout = realTimeout;
      });
    for (const close of [...open].reverse()) await close();
  }
report("agents");
