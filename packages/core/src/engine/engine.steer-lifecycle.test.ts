import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import type { CreateMessageOptions } from "../llm/types.js";
import { deliverAsyncUserAnswer } from "../protocol/async-user-answer.js";
import { ChatSession } from "../protocol/chat-session.js";
import type { LLMResponse, StreamEvent } from "../types.js";
import { Engine } from "./engine.js";
import type { EngineRunOptions } from "./run-types.js";

const provider = "fake-steer-lifecycle";
type Reply = Partial<LLMResponse> | void;
type Model = { requests: string[]; reply(options: CreateMessageOptions): Promise<Reply> | Reply };
const models = new Map<string, Model>();

class FakeClient extends LLMClientBase {
  protected initClient(): void {}
  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const model = models.get(this.model)!;
    model.requests.push(JSON.stringify(options.messages));
    const reply = await model.reply(options);
    const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
    this.recordUsage(usage, options);
    return { text: "done", toolCalls: [], stopReason: "stop", usage, ...reply };
  }
}
registerProvider(provider, FakeClient);

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

/** An MCP server that answers, or exits, only once `open` exists. */
const SLOW_SERVER = `
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
const [open, outcome] = process.argv.slice(2);
createInterface({ input: process.stdin }).on("line", async (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  while (!existsSync(open)) await new Promise((resolve) => setTimeout(resolve, 10));
  if (outcome === "fail") process.exit(2);
  const result = request.method === "initialize" ? {
    protocolVersion: request.params.protocolVersion,
    capabilities: { tools: {} }, serverInfo: { name: "slow", version: "1" }
  } : request.method === "tools/list" ? { tools: [] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
});
`;

function setup(reply: Model["reply"] = () => {}, startup?: "ready" | "fail") {
  const dir = mkdtempSync(join(tmpdir(), "engine-steer-lifecycle-"));
  const name = `${provider}-${crypto.randomUUID()}`;
  const model: Model = { requests: [], reply };
  models.set(name, model);
  const open = join(dir, "open");
  const server = join(dir, "server.mjs");
  writeFileSync(server, SLOW_SERVER);
  const engine = new Engine({
    llm: { provider, model: name, apiKey: "test" } as never,
    cwd: dir,
    sessionStorageDir: join(dir, "sessions"),
    settingsScope: "isolated",
    enabledBuiltinTools: [],
    headless: true,
    ...(startup && {
      mcpServers: {
        slow: {
          name: "slow",
          transport: "stdio" as const,
          command: process.execPath,
          args: [server, open, startup],
          connectTimeoutMs: 60_000,
          connectRetries: 0,
          required: startup === "fail",
        },
      },
    }),
  });
  cleanup.push(async () => {
    await engine.dispose();
    models.delete(name);
    rmSync(dir, { recursive: true, force: true });
  });
  const events: StreamEvent[] = [];
  const run = (
    task: string,
    options: Pick<
      EngineRunOptions,
      "signal" | "onStream" | "onSteerReady" | "sessionMessagePlan" | "trigger" | "teamAssignment"
    > = {},
  ) =>
    engine.run(task, {
      sessionId: "s",
      cwd: dir,
      ...options,
      onStream: (event) => {
        events.push(event);
        options.onStream?.(event);
      },
    });
  const types = () => events.map((event) => event.type);
  return { dir, engine, model, events, types, run, finishStartup: () => writeFileSync(open, "") };
}

const plan = {
  teamId: "team.launch",
  members: ["web", "qa"],
  group: {
    name: "Review",
    roster: ["lead", "web", "qa"].map((profileName) => ({ profileName, label: profileName })),
  },
};

describe("messages sent into a run", () => {
  it("leave follow-ups in the Host queue for a new team selection, including on resume", async () => {
    const f = setup();
    const offered: boolean[] = [];
    const attempts = {
      onSteerReady: () => offered.push(true),
      onStream(event: StreamEvent) {
        if (event.type === "session_started")
          offered.push(f.engine.enqueueSteer("s", "@qa verify", "next", "ask-user-1").accepted);
      },
    };
    await f.run("@web check", { ...attempts, sessionMessagePlan: plan });
    await f.run("continue review", attempts);
    expect(offered).toEqual([false, false]);
    expect(f.model.requests.join("")).toContain("continue review");
    expect(f.model.requests.join("")).not.toContain("@qa verify");
    expect(f.types()).not.toContain("steer_injected");
  });

  it("keep unrelated inputs out of a member report and restore normal steering afterwards", async () => {
    const f = setup();
    const offered: boolean[] = [];
    const onStream = (event: StreamEvent) => {
      if (event.type === "session_started")
        offered.push(f.engine.enqueueSteer("s", "follow up", "next").accepted);
    };
    await f.run("review", { onStream, trigger: "host_message", teamAssignment: true });
    expect(f.model.requests.join("")).not.toContain("follow up");
    await f.run("direct", { onStream });
    expect(offered).toEqual([false, true]);
    expect(f.model.requests).toContainEqual(expect.stringMatching(/direct.*follow up/));
  });

  it("are accepted while the run is still connecting its tools", async () => {
    const f = setup(undefined, "ready");
    let accepted: unknown;
    const result = await f.run("first task", {
      onStream: (event) => {
        if (event.type !== "session_started") return;
        accepted = f.engine.enqueueSteer("s", "and the second one", "steer-1", "client-1");
        f.finishStartup();
      },
    });
    expect(accepted).toEqual({ accepted: true, id: "steer-1" });
    expect(result.reason).toBe("completed");
    // The first request already has it, after the task that opened the run.
    expect(f.model.requests).toHaveLength(1);
    expect(f.model.requests[0]).toMatch(/first task.*and the second one/);
    expect(f.events).toContainEqual(
      expect.objectContaining({
        type: "steer_injected",
        id: "steer-1",
        clientMessageId: "client-1",
      }),
    );
    expect(f.types()).not.toContain("steer_undelivered");
  });

  it("go back to the host when Stop ends the run, and stay out of the next one", async () => {
    const abort = new AbortController();
    const f = setup(({ signal }) => {
      if (f.model.requests.length > 1) return;
      expect(f.engine.enqueueSteer("s", "too late", "steer-1", "client-1").accepted).toBe(true);
      abort.abort();
      signal?.throwIfAborted();
    });
    const stopped = await f.run("first task", { signal: abort.signal });
    expect(stopped.reason).toBe("aborted_streaming");
    expect(f.events).toContainEqual(
      expect.objectContaining({
        type: "steer_undelivered",
        sessionId: "s",
        items: [{ id: "steer-1", clientMessageId: "client-1" }],
      }),
    );
    expect(f.types().indexOf("steer_undelivered")).toBeLessThan(f.types().indexOf("turn_complete"));

    f.events.length = 0;
    expect((await f.run("another task")).reason).toBe("completed");
    expect(f.model.requests.at(-1)).toContain("another task");
    expect(f.model.requests.at(-1)).not.toContain("too late");
    expect(f.types()).not.toContain("steer_injected");
    expect(f.types()).not.toContain("steer_undelivered");
    // A host that asks to withdraw it only now still learns it was never read.
    expect(f.engine.unsteer("s", "steer-1")).toBe(true);
    expect(f.engine.unsteer("s", "never-sent")).toBe(false);
  });

  it("go back to the host when the run fails before its first request", async () => {
    const f = setup(undefined, "fail");
    const result = await f.run("first task", {
      onStream: (event) => {
        if (event.type !== "session_started") return;
        f.engine.enqueueSteer("s", "never read", "steer-1", "client-1");
        f.finishStartup();
      },
    });
    expect(result.reason).toBe("model_error");
    expect(f.model.requests).toEqual([]);
    expect(f.types().filter((type) => type === "steer_undelivered")).toHaveLength(1);
    expect(f.types().indexOf("steer_undelivered")).toBeLessThan(f.types().indexOf("turn_complete"));
  });

  it.each(["direct", "team"])(
    "keep a late answer to a %s question in its own turn",
    async (mode) => {
      const answered = Promise.withResolvers<void>();
      const f = setup(async () => {
        if (f.model.requests.length > 1) return;
        await deliverAsyncUserAnswer({
          session,
          requestId: "question-1",
          question: "Which colour?",
          answer: "Green",
          continuation: {},
          requestingRun: session.settled,
          isCurrent: () => true,
          resolveWorkspace: async () => ({ cwd: f.dir }),
          onStream() {},
          onBoundary: (status) => status !== "start" && answered.resolve(),
          onError: answered.reject,
        });
        return { stopReason: "refusal" };
      });
      const session = new ChatSession({ id: "s", engine: f.engine });
      const onStream = (event: StreamEvent) => void f.events.push(event);
      await session.enqueueTurn("first task", {
        cwd: f.dir,
        onStream,
        ...(mode === "team" && { sessionMessagePlan: plan }),
      });
      expect(f.types()).toContain("steer_undelivered");
      await answered.promise;
      expect(f.model.requests).toContainEqual(
        expect.stringMatching(/first task.*Which colour\?.*Green/),
      );
    },
  );

  it("are refused once the run has stopped reading them", async () => {
    const f = setup();
    let late: unknown;
    await f.run("first task", {
      onStream: (event) => {
        if (event.type === "turn_complete") late = f.engine.enqueueSteer("s", "late", "steer-1");
      },
    });
    expect(late).toEqual({ accepted: false, id: "steer-1" });
    expect(f.engine.enqueueSteer("s", "idle", "steer-2")).toEqual({
      accepted: false,
      id: "steer-2",
    });
  });
});
