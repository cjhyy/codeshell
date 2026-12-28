/**
 * A Session leaves memory because nobody used it for a while, not because the
 * user stopped it. Engine, manager, server, sub-agents and shells are real
 * here; only the model is scripted and the idle limit shortened.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { Engine } from "../engine/engine.js";
import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import type { CreateMessageOptions } from "../llm/types.js";
import { backgroundShellManager } from "../runtime/background-shell.js";
import { supportsOwnedServiceReadiness } from "../runtime/owned-service-readiness.js";
import { BackgroundParkLedger } from "../session/background-park-ledger.js";
import { asyncAgentRegistry } from "../tool-system/builtin/agent-registry.js";
import { notificationQueue } from "../tool-system/builtin/agent-notifications.js";
import { defaultSandboxConfig } from "../tool-system/sandbox/index.js";
import type { LLMResponse } from "../types.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import { AgentServer } from "./server.js";
import { Methods } from "./types.js";

const ID = "idle-eviction";
const PROVIDER = "idle-eviction-fixture";
const IDLE_MS = 250;
const SWEEP_MS = 50;

type Reply = string | { tool: string; args: Record<string, unknown> };
let respond: (request: CreateMessageOptions) => Reply | Promise<Reply>;
/** The newest message of every request the model answered. */
let heard: string[] = [];
let calls = 0;

class ScriptedModel extends LLMClientBase {
  protected initClient(): void {}
  async createMessage(request: CreateMessageOptions): Promise<LLMResponse> {
    const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
    this.recordUsage(usage, request);
    // Side requests, such as the Session title, offer no tools.
    if (request.tools?.length) heard.push(JSON.stringify(request.messages.at(-1)));
    const reply = request.tools?.length ? await respond(request) : "side request";
    return typeof reply === "string"
      ? { text: reply, toolCalls: [], stopReason: "stop", usage }
      : {
          text: "",
          toolCalls: [{ id: `call-${++calls}`, toolName: reply.tool, args: reply.args }],
          stopReason: "tool_use",
          usage,
        };
  }
}
registerProvider(PROVIDER, ScriptedModel);

const said = (request: CreateMessageOptions) => JSON.stringify(request.messages);

async function until(ready: () => boolean, failure: string, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(failure);
    await Bun.sleep(10);
  }
}

/** Longer than the idle limit and several sweeps after it. */
const pastIdleLimit = () => Bun.sleep(IDLE_MS + 6 * SWEEP_MS);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

interface FixtureOptions {
  idleMs?: number;
  /** Sessions that leave memory finish releasing their Engine only after this. */
  released?: Promise<void>;
  /** Leave the approvals and questions of this fixture open. */
  unanswered?: boolean;
}

function fixture({ idleMs = IDLE_MS, released, unanswered }: FixtureOptions = {}) {
  heard = [];
  const root = realpathSync(mkdtempSync(join(tmpdir(), "idle-eviction-")));
  const project = join(root, "project");
  const sessions = join(root, "sessions");
  mkdirSync(project);
  const restoreHome = setTestHome(join(root, "home"));
  const manager = new ChatSessionManager({
    runtime: {} as never,
    sessionStorageDir: sessions,
    idleTtlMs: idleMs,
    engineFactory: (slice) => {
      const engine = new Engine({
        ...slice,
        llm: { provider: PROVIDER, model: "fixture", apiKey: "test" } as never,
        cwd: slice.cwd ?? project,
        sessionStorageDir: sessions,
        settingsScope: "isolated",
        enabledBuiltinTools: ["Agent", "AskUserQuestion", "Bash", "ToolSearch", "WaitBackground"],
        headless: false,
        sandbox: defaultSandboxConfig("off"),
        maxTurns: 8,
      });
      const dispose = engine.dispose.bind(engine);
      if (released) engine.dispose = () => released.then(dispose);
      return engine;
    },
  });
  manager.startIdleSweeper(SWEEP_MS);

  const frames: any[] = [];
  const asked: { toolName: string; sourceSessionId?: string }[] = [];
  let deliver!: (message: unknown) => void;
  const server = new AgentServer({
    chatManager: manager,
    sessionDiskRoot: sessions,
    notificationPersistence: {
      fileForSession: (id) => join(sessions, id, "pending-notifications.json"),
    },
    transport: {
      send(message: any) {
        frames.push(message);
        if (message.method !== Methods.ApprovalRequest || message.params.childHost) return;
        const { connectionId, sessionId, generation, requestId, request, sourceSessionId } =
          message.params;
        asked.push({ toolName: request.toolName, sourceSessionId });
        if (unanswered) return;
        const answer = { connectionId, sessionId, generation, requestId };
        setTimeout(() =>
          deliver({
            jsonrpc: "2.0",
            id: `answer-${requestId}`,
            method: Methods.Approve,
            params: { ...answer, decision: { approved: true } },
          }),
        );
      },
      onMessage: (callback: (message: unknown) => void) => void (deliver = callback),
      close() {},
    } as never,
  });
  cleanups.push(async () => {
    await server.close();
    asyncAgentRegistry.reset();
    notificationQueue.attachPersistence(null);
    notificationQueue.reset();
    restoreHome();
    rmSync(root, { recursive: true, force: true });
  });

  let requests = 0;
  const request = async (method: string, params: object = {}) => {
    const id = `request-${++requests}`;
    deliver({ jsonrpc: "2.0", id, method, params: { sessionId: ID, ...params } });
    const reply = () => frames.find((frame) => frame.id === id);
    await until(() => !!reply(), `${method} was not answered`);
    return reply();
  };
  const ledger = new BackgroundParkLedger(sessions);
  return {
    manager,
    project,
    asked,
    request,
    run: (task: string) =>
      request(Methods.Run, {
        task,
        cwd: project,
        permissionMode: "default",
        projectTrusted: true,
        clientMessageId: `message-${++requests}`,
      }),
    wait: () => ledger.read(ID)?.stage,
    evicted: () => until(() => !manager.get(ID), "the idle Session never left memory"),
    /** Turns the server started by itself. */
    wakes: () =>
      frames.filter(
        ({ params }) =>
          params?.event?.type === "session_started" && params.event.trigger === "background_wake",
      ).length,
  };
}

/**
 * Starts a command that holds until `file` exists, then asks to be told when it
 * is over or, given a `port`, when the service it starts there answers.
 */
function buildThenWait(file: string, port?: number) {
  let step = 0;
  const work = port
    ? `exec node -e 'require("node:net").createServer(s => s.destroy()).listen(${port}, "127.0.0.1")'`
    : "echo built";
  return (request: CreateMessageOptions): Reply => {
    step += 1;
    if (step === 1)
      return {
        tool: "Bash",
        args: {
          command: `until [ -f '${file}' ]; do sleep 0.05; done; ${work}`,
          run_in_background: true,
          background_behavior: "observe_only",
          ...(port && { service_port: port }),
        },
      };
    if (step === 2) return { tool: "ToolSearch", args: { query: "select:WaitBackground" } };
    if (step === 3) {
      const [work_ref] = said(request).match(/bg1\.shell\.[\w.-]+/)!;
      const [readiness_ref] = said(request).match(/tcp1\.[\w-]+/) ?? [];
      const target = port
        ? { work_ref, until: "ready", readiness_ref }
        : { work_ref, until: "terminal" };
      return {
        tool: "WaitBackground",
        args: {
          action: "wait",
          mode: "park",
          match: "all",
          timeout_ms: 600_000,
          targets: [target],
        },
      };
    }
    return "Told how the command stands.";
  };
}

describe("a Session that waits for a command", () => {
  test("leaves memory and is reopened for one turn when the command ends", async () => {
    const f = fixture();
    const go = join(f.project, "go");
    respond = buildThenWait(go);
    const reply = await f.run("Build, then go on once it is built.");
    expect(reply.result).toMatchObject({ completionKind: "background_wait" });
    expect(f.wait()).toBe("armed");

    await f.evicted();
    expect(f.wait()).toBe("armed");
    expect(f.wakes()).toBe(0);

    writeFileSync(go, "");
    await until(() => f.wait() === "consumed", "the Session was not continued");
    await pastIdleLimit();
    expect(f.wakes()).toBe(1);
  }, 120_000);

  test("is continued when the command ends while its Engine is still being released", async () => {
    const released = Promise.withResolvers<void>();
    const f = fixture({ released: released.promise });
    const go = join(f.project, "go");
    respond = buildThenWait(go);
    try {
      await f.run("Build, then go on once it is built.");
      await f.evicted();
      writeFileSync(go, "");
      await until(() => f.wait() === "ready", "the command's end went unnoticed");
      await pastIdleLimit();
    } finally {
      released.resolve();
    }
    await until(() => f.wait() === "consumed", "the Session was not continued");
    expect(f.wakes()).toBe(1);
  }, 120_000);

  test.each(["in memory", "out of memory"])(
    "is not continued after the user stopped it %s",
    async (where) => {
      const f = fixture({ idleMs: where === "in memory" ? 600_000 : IDLE_MS });
      const go = join(f.project, "go");
      respond = buildThenWait(go);
      await f.run("Build, then go on once it is built.");
      if (where === "out of memory") await f.evicted();
      expect(f.wait()).toBe("armed");

      expect((await f.request(Methods.Cancel)).error).toBeUndefined();
      expect(f.wait()).toBe("revoked");
      writeFileSync(go, "");
      await until(
        () => backgroundShellManager.listForSession(ID).every(({ status }) => status !== "running"),
        "the command never ended",
      );
      await pastIdleLimit();
      expect(f.wakes()).toBe(0);
    },
    120_000,
  );

  test.skipIf(!supportsOwnedServiceReadiness())(
    "stays in memory while a service it waits for is checked through its Engine",
    async () => {
      const f = fixture();
      const go = join(f.project, "go");
      const reservation = createServer().listen(0, "127.0.0.1");
      await once(reservation, "listening");
      const { port } = reservation.address() as AddressInfo;
      await new Promise((closed) => reservation.close(closed));
      respond = buildThenWait(go, port);
      await f.run("Start the service, then go on once it answers.");
      expect(f.wait()).toBe("armed");

      await pastIdleLimit();
      expect(f.wait()).toBe("armed");
      expect(f.wakes()).toBe(0);
      writeFileSync(go, "");
      await until(() => f.wait() === "consumed", "the Session was not continued");
      expect(f.wakes()).toBe(1);
      expect(heard.at(-1)).toContain('\\"status\\":\\"ready\\"');
      await f.evicted();
    },
    120_000,
  );
});

/** Starts a background agent that makes one tool call once `go` allows it. */
function delegate(go: Promise<void>, call: Reply) {
  const child: string[] = [];
  const parent: string[] = [];
  respond = async (request) => {
    const last = JSON.stringify(request.messages.at(-1));
    if (request.tools!.some(({ name }) => name === "Agent")) {
      parent.push(last);
      if (parent.length > 1) return "Told how the agent ended.";
      const args = { description: "Note", prompt: "Do the note.", run_in_background: true };
      return { tool: "Agent", args };
    }
    child.push(last);
    if (child.length > 1) return "That is all I could do.";
    await go;
    return call;
  };
  return { child, parent };
}

describe("a background agent", () => {
  test("can still ask for approval after its parent sat idle past the limit", async () => {
    const f = fixture();
    const go = Promise.withResolvers<void>();
    const note = join(f.project, "note.txt");
    const heard = delegate(go.promise, {
      tool: "Bash",
      args: { command: `echo hi > '${note}'` },
    });
    await f.run("Have an agent write the note.");
    await pastIdleLimit();
    go.resolve();

    await until(() => f.wakes() === 1, "the parent never heard from its agent");
    expect(f.asked).toEqual([{ toolName: "Bash", sourceSessionId: expect.any(String) }]);
    expect(existsSync(note)).toBe(true);
    await until(() => heard.parent.length === 2, "the parent was not continued");
    expect(heard.parent[1]).toContain('status=\\"completed\\"');
    await f.evicted();
  }, 120_000);

  const bash: Reply = { tool: "Bash", args: { command: "echo hi > note.txt" } };
  const question: Reply = { tool: "AskUserQuestion", args: { question: "Which note?" } };
  test.each([
    ["an approval", "before it asks", bash],
    ["an answer", "before it asks", question],
    ["an approval", "while it waits", bash],
    ["an answer", "while it waits", question],
  ] as const)(
    "that needs %s fails and says why when its parent is closed %s",
    async (_, when, call) => {
      const f = fixture({ unanswered: true });
      const go = Promise.withResolvers<void>();
      const heard = delegate(go.promise, call);
      await f.run("Have an agent write the note.");
      if (when === "while it waits") {
        go.resolve();
        await until(() => f.asked.length === 1, "the agent never asked");
      }
      expect((await f.request(Methods.CloseSession)).result).toEqual({ ok: true });
      go.resolve();

      await until(() => heard.child.length === 2, "the agent was left hanging");
      expect(heard.child[1]).toContain("the parent session was closed");
      await until(() => notificationQueue.getSnapshot(ID).length === 1, "its end was not reported");
      expect(notificationQueue.getSnapshot(ID)[0]!.payload).toMatchObject({
        status: "failed",
        error: expect.stringContaining("the parent session was closed"),
        finalText: "That is all I could do.",
      });
      expect(existsSync(join(f.project, "note.txt"))).toBe(false);
    },
    120_000,
  );
});
