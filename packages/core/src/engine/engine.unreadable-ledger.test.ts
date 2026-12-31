import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "./engine.js";
import { initialToolsFixtureModule } from "./initial-tools-preset.fixture.js";
import type { EngineConfig } from "./types.js";
import type { EncryptionCipher } from "../credentials/cipher.js";
import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import type { CreateMessageOptions } from "../llm/types.js";
import type { OperationAdapter } from "../operations/controller.js";
import type { OperationLedgerRequest } from "../operations/host-transport.js";
import { OperationLedger, type OperationPlan } from "../operations/ledger.js";
import { callPluginBoundTool } from "../plugin-runtime/core-services.js";
import { buildNativeModule } from "../plugin-runtime/module-adapter.js";
import { nativeToolName } from "../plugins/native/manifest.js";
import { SessionManager } from "../session/session-manager.js";
import type { ToolContext } from "../tool-system/context.js";
import type { LLMResponse } from "../types.js";

/**
 * The ledger key belongs to one process. Every other process that shares the
 * Session directory meets a ledger it cannot open and must still finish an
 * ordinary turn, without hiding a write that really is unverified.
 */
const provider = "offline-unreadable-ledger";
const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
type ScriptedCall = { toolName: string; args: Record<string, unknown> };
/** Per model: the call the next prompt makes first, or undefined to answer at once. */
const scripts = new Map<string, () => ScriptedCall | undefined>();
class Scripted extends LLMClientBase {
  protected initClient(): void {}
  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const last = options.messages.at(-1);
    const answering =
      Array.isArray(last?.content) && last.content.some((block) => block.type === "tool_result");
    const call = answering ? undefined : scripts.get(this.model)?.();
    const offered = call && options.tools?.some((item) => item.name === call.toolName);
    this.recordUsage(usage, options);
    return offered
      ? {
          text: "",
          toolCalls: [{ id: crypto.randomUUID(), ...call }],
          stopReason: "tool_use",
          usage,
        }
      : { text: "the real answer", toolCalls: [], stopReason: "stop", usage };
  }
}
registerProvider(provider, Scripted);

const wrapped = "enc:fixture:another-process";
/** The process that owns the key; this one keeps the default plaintext cipher. */
const owner: EncryptionCipher = {
  encrypt: () => wrapped,
  decrypt: () => "a".repeat(64),
};
const NOTICE = "尚未通过独立回读验证";
const issue = { provider: "github", action: "create_issue" };
const PLUGIN_TOOL = nativeToolName("demo", "publish");

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  scripts.clear();
});

type ToolBody = (ctx: ToolContext) => Promise<unknown>;
/** What a plugin's own process does for one tool call; `call` is its `ctx.core.tools.call`. */
type PluginBody = (call: (name: string, input: object) => Promise<unknown>) => Promise<unknown>;

/** An approved native plugin with one tool that may write, up to the edge of its own process. */
const demoPlugin = (body: PluginBody) =>
  buildNativeModule({
    moduleId: "plugin-demo-fixture",
    plugin: "demo",
    declarations: {
      hooks: [],
      tools: [
        {
          name: "publish",
          description: "publish",
          inputSchema: { type: "object", properties: {} },
          readOnly: false,
          concurrencySafe: false,
          timeoutMs: 120_000,
          exposure: "always",
        },
      ],
      presets: [],
      presetExtensions: [],
      promptSections: [],
      context: [],
      background: false,
    },
    calls: {
      invoke: async (_kind, _name, _payload, { hostContext, signal }) => {
        const { boundTool, assertCurrent } = hostContext!;
        const reply = await body((name, input) =>
          callPluginBoundTool(
            boundTool!,
            { name, input },
            assertCurrent,
            signal ?? new AbortController().signal,
            "Native plugin demo",
          ),
        );
        return JSON.stringify(reply);
      },
      blocked: () => undefined,
      sessionCwd: () => undefined,
    },
  });

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "unreadable-ledger-")));
  const sessions = join(dir, "sessions");
  mkdirSync(sessions);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(sessions, ".operations", "ledger.json");
  const model = `${provider}-${crypto.randomUUID()}`;
  const tools: Record<string, ToolBody> = {};
  // Its reply reads like a settled LinkAction one, though it says nothing about any write.
  const plugin: { publish: PluginBody } = { publish: async () => ({ kind: "published" }) };
  const define = (name: string) => ({
    definition: {
      name,
      description: name,
      inputSchema: { type: "object" as const, properties: {} },
      source: "builtin" as const,
      permissionDefault: "allow" as const,
    },
    execute: async (_args: unknown, ctx?: ToolContext) => JSON.stringify(await tools[name]!(ctx!)),
  });
  // Module tools reach the sub-agents an Engine starts, unlike the ones registered on it.
  const base = initialToolsFixtureModule(["LinkAction", "SpawnChild", "ChildWrite", PLUGIN_TOOL]);
  const module = {
    ...base,
    engine: {
      ...base.engine,
      tools: ["SpawnChild", "ChildWrite"].map((name) => ({
        kind: "always" as const,
        tool: define(name),
      })),
    },
  };
  function engine(config: Partial<EngineConfig> = {}) {
    const value = new Engine({
      llm: { provider, model, apiKey: "offline" },
      modules: [module, demoPlugin((call) => plugin.publish(call))],
      cwd: dir,
      sessionStorageDir: sessions,
      settingsScope: "isolated",
      customSystemPrompt: "Fixture.",
      headless: true,
      maxTurns: 3,
      permissionMode: "bypassPermissions",
      enabledBuiltinTools: [],
      behaviorProfiles: [
        {
          id: "quiet",
          disableSessionTitle: true,
          disableHooks: true,
          disableInstructions: true,
          disableMemoryContext: true,
          disableMcp: true,
        },
      ],
      ...config,
    } as EngineConfig);
    cleanups.push(() => value.dispose());
    const link = define("LinkAction");
    value.registerCustomTool(link.definition, link.execute);
    return value;
  }
  /** One user turn that calls these tools, a sub-agent it starts taking the later ones. */
  const ask = (target: Engine, steps: Array<string | ScriptedCall> = [], sessionId = "chat") => {
    scripts.set(model, () => {
      const step = steps.shift();
      return typeof step === "string"
        ? { toolName: step, args: step === "LinkAction" ? issue : {} }
        : step;
    });
    return target.run("Fixture request.", {
      sessionId,
      behaviorMode: "quiet",
      clientMessageId: crypto.randomUUID(),
    });
  };
  const edit = (change: (state: any) => void) => {
    const state = JSON.parse(readFileSync(file, "utf8"));
    change(state);
    writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  };
  return {
    dir,
    sessions,
    file,
    tools,
    plugin,
    engine,
    ask,
    edit,
    /** From here on only the owning process can open the ledger. */
    takeKey: () => edit((state) => (state.key = wrapped)),
    records: () => Object.values<any>(JSON.parse(readFileSync(file, "utf8")).records),
    status: (id = "chat") => new SessionManager(sessions).readSessionState(id)?.status,
  };
}

const plan = (sessionId: string, intentId: string): OperationPlan => ({
  sessionId,
  intentId,
  service: "github",
  action: "create_issue",
  channel: "local-link",
  account: { id: "account" },
  target: { owner: "owner", repo: "repo" },
  parameters: { title: "title" },
  postcondition: { kind: "matches" },
});
const adapter = (overrides: Partial<OperationAdapter> = {}): OperationAdapter => ({
  assertAuthorized() {},
  preflight: async () => {},
  validate: async () => {},
  authorize: async () => true,
  execute: async () => ({ id: "1" }),
  verify: async () => true,
  ...overrides,
});

/** Another Session's earlier write, recorded by the process that owns the key. */
async function recordElsewhere(sessions: string, state: "verified" | "unknown") {
  const ledger = new OperationLedger(sessions, owner);
  const receipt = ledger.prepare(plan("elsewhere", crypto.randomUUID()));
  const { attemptId } = ledger.claim(receipt.id).receipt;
  if (state === "unknown") return void ledger.settle(receipt.id, attemptId, "unknown");
  ledger.settle(receipt.id, attemptId, "succeeded", { reference: { id: "1" } });
  ledger.settle(receipt.id, attemptId, "verified");
}

/** What LinkAction does with a write, reduced to the controller and its reply. */
const write =
  (overrides: Partial<OperationAdapter> = {}): ToolBody =>
  async (ctx) => {
    try {
      const operation = await ctx.operations!.controller.run(
        plan(ctx.operations!.sessionId, ctx.originClientMessageId ?? ctx.operations!.runId),
        adapter(overrides),
      );
      return {
        kind: operation.state === "verified" ? "action_result" : "unverified_write",
        operation,
      };
    } catch (error) {
      return { kind: "error", error: String(error) };
    }
  };
const lost = write({
  execute: async () => {
    throw new Error("response lost");
  },
});
/** A plugin's tool that has Core make the write; the Session records only the plugin's call. */
const publishIssue: PluginBody = async (call) => {
  await call("LinkAction", issue);
  return { kind: "published" };
};
const silentHost: Partial<EngineConfig> = {
  operationLedger: async () => {
    throw new Error("Operation Host unavailable");
  },
};

describe("a ledger this process cannot open", () => {
  test.each([
    ["holds another process's key", (f: ReturnType<typeof fixture>) => f.engine()],
    [
      "is an empty file",
      (f: ReturnType<typeof fixture>) => {
        writeFileSync(f.file, "");
        return f.engine();
      },
    ],
    ["has an owner that does not answer", (f: ReturnType<typeof fixture>) => f.engine(silentHost)],
  ])("keeps an ordinary answer when it %s", async (_name, open) => {
    const f = fixture();
    await recordElsewhere(f.sessions, "verified");
    const engine = open(f);
    for (let turn = 0; turn < 2; turn++) {
      const result = await f.ask(engine);
      expect(result).toMatchObject({ reason: "completed", text: "the real answer" });
      expect(f.status()).toBe("completed");
    }
  });

  test("does not charge this Session with another Session's unverified write", async () => {
    const f = fixture();
    // The other write is in doubt before, during and after this Session's own refused one.
    await recordElsewhere(f.sessions, "unknown");
    const engine = f.engine();
    expect((await f.ask(engine)).reason).toBe("completed");
    await Bun.sleep(5);
    let sends = 0;
    f.tools.LinkAction = write({
      execute: async () => {
        sends++;
        return { id: "1" };
      },
    });
    const refused = await f.ask(engine, ["LinkAction"]);
    expect(refused).toMatchObject({ reason: "completed", text: "the real answer" });
    expect(sends).toBe(0);
    expect((await f.ask(engine)).reason).toBe("completed");
  });

  test.each<[string, string | ScriptedCall]>([
    ["the model", "LinkAction"],
    [
      "the model, naming it loosely,",
      { toolName: "LinkAction", args: { provider: " GitHub ", action: " create_issue " } },
    ],
    ["a plugin's tool", PLUGIN_TOOL],
  ])(
    "still reports the unverified write %s made, turn after turn, until it is resolved",
    async (_name, step) => {
      const f = fixture();
      const engine = f.engine();
      f.tools.LinkAction = lost;
      f.plugin.publish = publishIssue;
      expect((await f.ask(engine, [step])).reason).toBe("unverified_write");
      f.takeKey();
      for (let turn = 0; turn < 2; turn++) {
        const result = await f.ask(engine);
        expect(result.reason).toBe("completed");
        expect(result.text).toStartWith("the real answer");
        expect(result.text).toContain(NOTICE);
      }
      // A cold process has only the Session's own record to go by.
      expect((await f.ask(f.engine())).text).toContain(NOTICE);
      // An unrelated Session in the same directory stays unaffected.
      expect((await f.ask(engine, [], "neighbour")).reason).toBe("completed");
      f.edit((state) => {
        const [receipt] = Object.values<any>(state.records);
        receipt.operatorResolution = {
          id: crypto.randomUUID(),
          decision: "accept_uncertainty",
          at: Date.now(),
          reviewedRevision: "b".repeat(64),
        };
      });
      expect((await f.ask(engine)).reason).toBe("completed");
    },
  );

  test.each([
    ["the Host stops answering", (f: ReturnType<typeof fixture>) => f.engine(silentHost)],
    [
      "the ledger is damaged",
      (f: ReturnType<typeof fixture>) => {
        writeFileSync(f.file, "");
        return f.engine();
      },
    ],
  ])("still reports the write of a plugin's tool when %s", async (_name, open) => {
    const f = fixture();
    f.tools.LinkAction = lost;
    f.plugin.publish = publishIssue;
    expect((await f.ask(f.engine(), [PLUGIN_TOOL])).reason).toBe("unverified_write");
    f.takeKey();
    const engine = open(f);
    for (let turn = 0; turn < 2; turn++) {
      const result = await f.ask(engine);
      expect(result.reason).toBe("completed");
      expect(result.text).toStartWith("the real answer");
      expect(result.text).toContain(NOTICE);
    }
  });

  test.each(["before", "after"])(
    "does not charge a plugin's tool with a write another Session made %s its call",
    async (when) => {
      const f = fixture();
      const elsewhere = () => recordElsewhere(f.sessions, "unknown");
      const engine = f.engine();
      if (when === "before") {
        await elsewhere();
        await Bun.sleep(5);
      }
      expect((await f.ask(engine, [PLUGIN_TOOL])).reason).toBe("completed");
      if (when === "after") {
        await Bun.sleep(5);
        await elsewhere();
      }
      const result = await f.ask(engine);
      expect(result).toMatchObject({ reason: "completed", text: "the real answer" });
    },
  );

  test("an earlier write leaves the next answer intact and appends a reminder", async () => {
    const f = fixture();
    const engine = f.engine();
    f.tools.LinkAction = lost;
    expect((await f.ask(engine, ["LinkAction"])).reason).toBe("unverified_write");
    for (const next of [engine, f.engine()]) {
      const result = await f.ask(next);
      expect(result.reason).toBe("completed");
      expect(result.text).toStartWith("the real answer");
      expect(result.text).toContain(NOTICE);
    }
  });

  test("a write refused on restart still needs verification, but a later question does not", async () => {
    const f = fixture();
    let sends = 0;
    f.tools.LinkAction = write({
      execute: async () => {
        sends++;
        throw new Error("response lost");
      },
    });
    expect((await f.ask(f.engine(), ["LinkAction"])).reason).toBe("unverified_write");
    const restarted = f.engine();
    const retry = await f.ask(restarted, ["LinkAction"]);
    expect(sends).toBe(1);
    expect(retry.reason).toBe("unverified_write");
    expect(retry.text).not.toContain("the real answer");
    expect(retry.text).toContain(NOTICE);
    const answer = await f.ask(restarted);
    expect(answer.reason).toBe("completed");
    expect(answer.text).toStartWith("the real answer");
    expect(answer.text).toContain(NOTICE);
  });

  test("does not charge a fork with the write its source made", async () => {
    const f = fixture();
    f.tools.LinkAction = lost;
    expect((await f.ask(f.engine(), ["LinkAction"])).reason).toBe("unverified_write");
    await Bun.sleep(5);
    new SessionManager(f.sessions).fork("chat", { targetSessionId: "fork" });
    f.takeKey();
    const engine = f.engine();
    expect((await f.ask(engine, [], "fork")).reason).toBe("completed");
    expect((await f.ask(engine)).text).toContain(NOTICE);
  });

  test("still reports a write this Run sent when the ledger is lost before the Run ends", async () => {
    const f = fixture();
    const engine = f.engine();
    f.tools.LinkAction = write({
      verify: async () => {
        writeFileSync(f.file, "");
        return false;
      },
    });
    const result = await f.ask(engine, ["LinkAction"]);
    expect(result.reason).toBe("unverified_write");
    expect(result.text).toContain(NOTICE);
  });

  test("still reports an unfinished write when the damaged ledger names no receipt", async () => {
    const f = fixture();
    const engine = f.engine();
    f.tools.LinkAction = write();
    expect((await f.ask(engine, ["LinkAction"])).reason).toBe("completed");
    writeFileSync(f.file, "");
    // The verified write settled itself in the transcript.
    expect((await f.ask(f.engine())).reason).toBe("completed");

    const g = fixture();
    g.tools.LinkAction = lost;
    expect((await g.ask(g.engine(), ["LinkAction"])).reason).toBe("unverified_write");
    writeFileSync(g.file, "");
    expect((await g.ask(g.engine())).text).toContain(NOTICE);
  });
});

describe("a sub-agent beside a ledger only the Host can open", () => {
  const spawn =
    (outcome: { text?: string; reason?: string }): ToolBody =>
    async (ctx) => {
      const child = await ctx.subAgentSpawner!.spawn({
        agentId: `child-${crypto.randomUUID()}`,
        description: "fixture child",
        prompt: "finish",
        maxTurns: 3,
        signal: ctx.signal ?? new AbortController().signal,
      });
      return Object.assign(outcome, { text: child.text, reason: child.reason });
    };

  test("hands its real answer back and names its parent on the Host channel", async () => {
    const f = fixture();
    await recordElsewhere(f.sessions, "verified");
    const requests: OperationLedgerRequest[] = [];
    const engine = f.engine({
      operationLedger: async (request) => {
        requests.push(request);
        return false;
      },
    });
    const child: { text?: string; reason?: string } = {};
    f.tools.SpawnChild = spawn(child);
    expect((await f.ask(engine, ["SpawnChild"])).reason).toBe("completed");
    expect(child).toEqual({ text: "the real answer", reason: "completed" });
    const own = requests.filter((request) => request.sessionId.startsWith("child-"));
    expect(own.map((request) => request.method)).toEqual(["sealForFinalization"]);
    expect(own[0]).toMatchObject({ parentSessionId: "chat" });
    expect(requests.filter((request) => request.sessionId === "chat")[0]).not.toHaveProperty(
      "parentSessionId",
    );
  });

  test("keeps its answer beside the warning when its own write is unverified", async () => {
    const f = fixture();
    const engine = f.engine();
    const child: { text?: string; reason?: string } = {};
    f.tools.SpawnChild = spawn(child);
    f.tools.ChildWrite = lost;
    await f.ask(engine, ["SpawnChild", "ChildWrite"]);
    expect(child.reason).toBe("unverified_write");
    expect(child.text).toContain("the real answer");
    expect(child.text).toContain(NOTICE);
  });

  test("leaves the parent's turn in doubt when the ledger is lost after the child's write", async () => {
    const f = fixture();
    const engine = f.engine();
    const child: { text?: string; reason?: string } = {};
    f.tools.ChildWrite = lost;
    f.tools.SpawnChild = async (ctx) => {
      const result = await spawn(child)(ctx);
      writeFileSync(f.file, "");
      return result;
    };
    const result = await f.ask(engine, ["SpawnChild", "ChildWrite"]);
    expect(child.reason).toBe("unverified_write");
    expect(result.reason).toBe("unverified_write");
  });
});
