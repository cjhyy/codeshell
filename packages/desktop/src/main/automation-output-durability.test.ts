import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { guardProjectScopeNetwork } from "../../../server/src/panels/__fixtures__/project-scope-network.js";

guardProjectScopeNetwork(afterAll);
const { Engine, HeadlessApprovalBackend, makeUpdateAutomationMemoryTool } =
  await import("@cjhyy/code-shell-core");
const { SessionOutputPublisher, defaultSandboxConfig, readOutputJournal } =
  await import("@cjhyy/code-shell-core/internal");
const { LLMClientBase } = await import("../../../core/src/llm/client-base.js");
const { registerProvider } = await import("../../../core/src/llm/client-factory.js");
// The runner's real target dependencies; only the profile store location is synthetic.
const { applyAutomationTarget, automationCeilingRefusal, readAutomationProfileView } =
  await import("./automation-target-run.js");
const targetBindings = {
  applyAutomationTarget,
  automationCeilingRefusal,
  readAutomationProfileView,
};

class AutomationOutputClient extends LLMClientBase {
  protected initClient(): void {}
  async createMessage(options: any) {
    options.onChunk?.({ type: "text", text: "automation text" });
    return {
      text: "automation text",
      toolCalls: [],
      stopReason: "stop",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
  }
}
registerProvider("automation-output-fixture", AutomationOutputClient);

// Execute the actual production runner with its real Engine and persistence,
// without booting Electron or loading operator project/browser configuration.
const source = readFileSync(new URL("./automation-host.ts", import.meta.url), "utf8");
const parsed = ts.createSourceFile("automation.ts", source, ts.ScriptTarget.Latest, true);
const runner = parsed.statements.find(
  (node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "buildDesktopAutomationRunner",
)!;
const compiled = ts.transpileModule(runner.getText(parsed).replace(/^export /, ""), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

test("actual headless automation runner persists cleanup failures with its captured source and rejects replacement", async () => {
  for (const replace of [false, true]) {
    const directory = mkdtempSync(join(tmpdir(), "automation-output-lifetime-"));
    const events: Array<{ id: string; event: any }> = [];
    const operationRuns: string[] = [];
    let operationInput: NonNullable<ConstructorParameters<typeof Engine>[0]["operationLedger"]>;
    let runCurrent: (() => boolean) | undefined;
    let authorityClosed = false;
    let sid: string | undefined,
      released = 0;
    class CleanupFaultEngine extends Engine {
      constructor(options: any) {
        super({
          ...options,
          sessionStorageDir: join(directory, "sessions"),
          settingsScope: "isolated",
          enabledBuiltinTools: [],
          maxTurns: 1,
        });
        operationInput = options.operationLedger;
        this.getHookRegistry().clear();
      }
      override async run(task: string, options: any) {
        await super.run(task, { ...options, behaviorMode: "isolatedTask" });
        const request = {
          sessionId: sid!,
          runId: operationRuns[0],
          method: "sealForFinalization" as const,
          args: [sid],
        };
        await expect(operationInput({ ...request, runId: "another" })).rejects.toThrow(
          "unavailable",
        );
        await expect(operationInput(request)).resolves.toBe(true);
        if (replace) {
          const manager = this.getSessionManager();
          rmSync(join(manager.getStorageDir(), sid!), { recursive: true });
          manager.create(directory, "replacement", "fixture", sid!);
        }
        throw new Error("actual cleanup fault");
      }
    }
    const build = runInNewContext(`${compiled}\nbuildDesktopAutomationRunner`, {
      Error,
      ...targetBindings,
      Engine: CleanupFaultEngine,
      SessionOutputPublisher,
      HeadlessApprovalBackend,
      makeUpdateAutomationMemoryTool,
      defaultSandboxConfig,
      resolveDesktopAutomationWorkspace: () => ({ cwd: directory, projectTrusted: false }),
      SettingsManager: class {
        get() {
          return {};
        }
      },
      resolveLLMConfigForTag: () => ({
        provider: "automation-output-fixture",
        model: "fixture",
        apiKey: "synthetic",
      }),
      readAutomationMemory: () => "",
      appendAutomationMemory() {},
      AUTOMATION_PROMPT_NOTE: "fixture",
      AUTOMATION_DISABLED_TOOLS: [],
      stablePromptHash: () => "fixture",
    });
    const runtime = {
      acquire: async () => ({
        bridge: undefined,
        release() {
          released++;
        },
      }),
    };
    try {
      const run = build(
        (id: string, event: unknown) => events.push({ id, event }),
        (meta: { sessionId: string }) => {
          sid = meta.sessionId;
        },
        runtime,
        undefined,
        {
          open(sessionId: string, runId: string, current: () => boolean) {
            expect(sessionId).toBe(sid);
            operationRuns.push(runId);
            runCurrent = current;
            return {
              run: async () => current(),
              close() {
                authorityClosed = true;
              },
            };
          },
        },
        undefined,
        undefined,
        "trusted-automation-creation",
      );
      await expect(
        run({
          job: { id: "job", prompt: "fixture" },
          prompt: "fixture",
          permissionMode: "default",
          sandboxMode: "auto",
          approvalBackend: new HeadlessApprovalBackend("approve-read-only"),
        }),
      ).rejects.toThrow(replace ? "replaced" : "actual cleanup fault");
      expect(sid).toBeDefined();
      const cleanup = events.filter(
        ({ event }) => event.type === "error" && event.error === "actual cleanup fault",
      );
      expect(cleanup).toHaveLength(replace ? 0 : 1);
      if (!replace) {
        const state = JSON.parse(
          readFileSync(join(directory, "sessions", sid!, "state.json"), "utf8"),
        );
        expect(state.sessionV2Creation).toMatchObject({
          id: "trusted-automation-creation",
          origin: "automation",
          runtime: "native",
        });
        expect(events.find(({ event }) => event.type === "session_started")?.event).toMatchObject({
          sessionId: sid,
          createdSessionAt: state.startedAt,
        });
        const page = readOutputJournal(join(directory, "sessions"), sid!, {
          through: cleanup[0].event.outputCursor,
        });
        expect(page.status).toBe("ok");
        expect(page.complete).toBe(true);
        expect(page.frames.at(-1)?.producer?.kind).toBe("host");
        expect(page.frames.some((frame) => frame.runId)).toBe(true);
        expect(cleanup[0].event.runId).toBeUndefined();
      }
      expect(released).toBe(1);
      expect(operationRuns).toHaveLength(1);
      expect(runCurrent?.()).toBe(false);
      expect(authorityClosed).toBe(true);
      await expect(
        operationInput!({
          sessionId: sid!,
          runId: operationRuns[0],
          method: "sealForFinalization",
          args: [sid],
        }),
      ).rejects.toThrow("unavailable");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("an isolated automation gets browser tools only when its job asked for a browser", async () => {
  const granted: unknown[] = [];
  class CapturingEngine {
    constructor(options: { enabledBuiltinTools?: string[] }) {
      granted.push(options.enabledBuiltinTools);
      throw new Error("captured");
    }
  }
  const build = runInNewContext(`${compiled}\nbuildDesktopAutomationRunner`, {
    Error,
    ...targetBindings,
    Engine: CapturingEngine,
    defaultSandboxConfig,
    resolveDesktopAutomationWorkspace: () => ({ cwd: tmpdir(), projectTrusted: false }),
    SettingsManager: class {
      get() {
        return {};
      }
    },
    resolveLLMConfigForTag: () => ({ provider: "automation-output-fixture", model: "f" }),
    readAutomationMemory: () => "",
    AUTOMATION_PROMPT_NOTE: "fixture",
    AUTOMATION_DISABLED_TOOLS: [],
    AUTOMATION_BROWSER_TOOLS: ["browser_navigate", "browser_observe"],
  });
  const runtime = { acquire: async () => ({ bridge: undefined, release() {} }) };
  const run = build(
    () => {},
    () => {},
    runtime,
  );
  for (const job of [
    { id: "plain", prompt: "fixture" },
    { id: "web", prompt: "fixture", browser: true },
  ])
    await expect(
      run({
        job,
        prompt: "fixture",
        permissionMode: "default",
        sandboxMode: "auto",
        approvalBackend: new HeadlessApprovalBackend("approve-read-only"),
      }),
    ).rejects.toThrow("captured");
  expect(granted).toEqual([undefined, ["browser_navigate", "browser_observe"]]);
});

test("an isolated automation takes its model from a project only once that project is trusted", async () => {
  const { resolveLLMConfigForTag, SettingsManager } = await import("@cjhyy/code-shell-core");
  const root = mkdtempSync(join(tmpdir(), "automation-model-trust-"));
  const restoreHome = setTestHome(join(root, "home"));
  const cwd = join(root, "project");
  for (const [directory, source] of [
    [join(root, "home"), "user"],
    [cwd, "project"],
  ] as const) {
    mkdirSync(join(directory, ".code-shell"), { recursive: true });
    writeFileSync(
      join(directory, ".code-shell", "settings.json"),
      JSON.stringify({
        ...(source === "user" && {
          credentials: [{ id: "openai-key", catalogId: "openai", apiKey: "fixture-user-key" }],
        }),
        modelConnections: [
          {
            id: "text",
            catalogId: "openai",
            tag: "text",
            model: "fixture",
            credentialId: "openai-key",
            baseUrl: `https://${source}.example.invalid/v1`,
          },
        ],
        defaults: { text: "text" },
      }),
    );
  }
  async function modelAddress(projectTrusted: boolean): Promise<string | undefined> {
    let address: string | undefined;
    const build = runInNewContext(`${compiled}\nbuildDesktopAutomationRunner`, {
      Error,
      ...targetBindings,
      Engine: class {
        constructor(options: { llm: { baseUrl?: string } }) {
          address = options.llm.baseUrl;
          throw new Error("captured");
        }
      },
      defaultSandboxConfig,
      resolveDesktopAutomationWorkspace: () => ({ cwd, projectTrusted }),
      SettingsManager,
      resolveLLMConfigForTag,
      readAutomationMemory: () => "",
      AUTOMATION_PROMPT_NOTE: "fixture",
      AUTOMATION_DISABLED_TOOLS: [],
    });
    const run = build(
      () => {},
      () => {},
      { acquire: async () => ({ bridge: undefined, release() {} }) },
    );
    await expect(run({ job: { id: "job", prompt: "fixture" }, prompt: "fixture" })).rejects.toThrow(
      "captured",
    );
    return address;
  }
  try {
    expect(await modelAddress(false)).toBe("https://user.example.invalid/v1");
    expect(await modelAddress(true)).toBe("https://project.example.invalid/v1");
  } finally {
    restoreHome();
    rmSync(root, { recursive: true, force: true });
  }
});

// The Engine under test is the built package, so its provider registry is the public one.
const { LLMClientBase: PublicClientBase, registerProvider: registerPublicProvider } =
  await import("@cjhyy/code-shell-core");
const targetCalls: Array<{ model: string; reasoning: unknown; system: string; turn: number }> = [];
let holdTargetRun: (() => void) | undefined;
class TargetFixtureClient extends PublicClientBase {
  protected initClient(): void {}
  async createMessage(options: any) {
    const turn = options.messages.filter((message: any) => message.role === "assistant").length;
    targetCalls.push({
      model: this.model,
      reasoning: (this as any).config.reasoning,
      system: options.systemPrompt,
      turn,
    });
    if (holdTargetRun) {
      holdTargetRun();
      const signal: AbortSignal | undefined = options.signal;
      if (signal?.aborted) throw signal.reason;
      await new Promise((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    }
    // First turn asks for a write; a read-only task must not get it.
    if (turn === 0)
      return {
        text: "",
        toolCalls: [
          {
            id: "write-1",
            toolName: "Write",
            args: { file_path: targetFile, content: "x" },
          },
        ],
        stopReason: "tool_use",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    return {
      text: "target done",
      toolCalls: [],
      stopReason: "stop",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
  }
}
registerPublicProvider("automation-target-fixture", TargetFixtureClient as never);
let targetFile = "";

test("a targeted task runs the real runner and Engine with its own model, digital human and read-only limit", async () => {
  const { saveWorkspaceProfile } = await import("@cjhyy/code-shell-core/internal");
  const directory = mkdtempSync(join(tmpdir(), "automation-target-runner-"));
  const previousHome = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = join(directory, "home");
  targetFile = join(directory, "written.txt");
  try {
    const base = { label: "Fixture", basePreset: "general" };
    saveWorkspaceProfile({
      ...base,
      name: "reviewer",
      mainInstruction: "PERSONA-REVIEWER-7",
      permissionCeiling: "default",
    });
    saveWorkspaceProfile({
      ...base,
      name: "tuned",
      mainInstruction: "PERSONA-TUNED-3",
      runtime: { id: "native", model: "conn-b", effort: "high" },
    });
    saveWorkspaceProfile({ ...base, name: "strict", permissionCeiling: "plan" });
    const engines: InstanceType<typeof Engine>[] = [];
    class TargetEngine extends Engine {
      constructor(options: any) {
        super({
          ...options,
          sessionStorageDir: join(directory, "sessions"),
          settingsScope: "isolated",
          enabledBuiltinTools: ["Write", "Read"],
          maxTurns: 3,
        });
        this.getHookRegistry().clear();
        const pool = this.getModelPool();
        pool.register({
          key: "conn-a",
          provider: "automation-target-fixture",
          model: "model-a",
          apiKey: "synthetic",
        });
        pool.register({
          key: "conn-b",
          provider: "automation-target-fixture",
          providerKind: "openrouter",
          model: "openai/gpt-5",
          apiKey: "synthetic",
        });
        engines.push(this);
      }
    }
    const build = runInNewContext(`${compiled}\nbuildDesktopAutomationRunner`, {
      Error,
      ...targetBindings,
      Engine: TargetEngine,
      SessionOutputPublisher,
      HeadlessApprovalBackend,
      makeUpdateAutomationMemoryTool,
      defaultSandboxConfig,
      resolveDesktopAutomationWorkspace: () => ({ cwd: directory, projectTrusted: false }),
      SettingsManager: class {
        get() {
          return {};
        }
      },
      resolveLLMConfigForTag: () => ({
        provider: "automation-target-fixture",
        model: "model-default",
        apiKey: "synthetic",
      }),
      readAutomationMemory: () => "",
      appendAutomationMemory() {},
      AUTOMATION_PROMPT_NOTE: "fixture",
      AUTOMATION_DISABLED_TOOLS: [],
      stablePromptHash: () => "fixture",
    });
    const scenario = async (job: Record<string, unknown>, signal?: AbortSignal) => {
      targetCalls.length = 0;
      const sessions: Array<{ sessionId: string; cronJobId: string }> = [];
      let released = 0;
      const run = build(
        () => {},
        (meta: { sessionId: string; cronJobId: string }) => sessions.push(meta),
        {
          acquire: async () => ({
            bridge: undefined,
            release() {
              released++;
            },
          }),
        },
      );
      const outcome = await run({
        job: { id: "target-job", prompt: "fixture", ...job },
        prompt: "fixture",
        permissionMode: "default",
        sandboxMode: "off",
        approvalBackend: new HeadlessApprovalBackend("approve-read-only"),
        signal,
      }).then(
        (result: unknown) => ({ result }),
        (error: Error) => ({ error: error.message }),
      );
      return { outcome, calls: [...targetCalls], sessions, released };
    };

    // Profile + explicit model: the task's model, persona and read-only tier all hold.
    const both = await scenario({ workspaceProfile: "reviewer", modelKey: "conn-a" });
    expect(both.outcome).toEqual({ result: { text: "target done", reason: "completed" } });
    // Every model call of the run (tool turn, final turn, any auxiliary call) is the task's model.
    expect([...new Set(both.calls.map((call) => call.model))]).toEqual(["model-a"]);
    expect(both.calls.length).toBeGreaterThanOrEqual(2);
    expect(both.calls[0]!.system).toContain("PERSONA-REVIEWER-7");
    expect(both.calls[0]!.reasoning).toBeUndefined();
    expect(both.sessions).toEqual([expect.objectContaining({ cronJobId: "target-job" })]);
    expect(existsSync(targetFile)).toBe(false);
    expect(both.released).toBe(1);
    const state = JSON.parse(
      readFileSync(join(directory, "sessions", both.sessions[0]!.sessionId, "state.json"), "utf8"),
    );
    expect(state.profileChoice).toEqual({ kind: "profile", name: "reviewer" });

    // Profile only: its own approved model arrives with its effort.
    const tuned = await scenario({ workspaceProfile: "tuned" });
    expect(tuned.outcome).toMatchObject({ result: { reason: "completed" } });
    expect(tuned.calls[0]).toMatchObject({
      model: "openai/gpt-5",
      reasoning: { mode: "effort", effort: "high" },
    });
    expect(tuned.calls[0]!.system).toContain("PERSONA-TUNED-3");

    // Unusable targets refuse this run (no permanent stop) before any model call or
    // session, and still clean up.
    for (const [job, mention] of [
      [{ modelKey: "conn-gone" }, "conn-gone"],
      [{ workspaceProfile: "deleted" }, "deleted"],
    ] as const) {
      const blocked = await scenario(job);
      expect(blocked.outcome).toEqual({ error: expect.stringContaining(mention) });
      expect(blocked.calls).toEqual([]);
      expect(blocked.sessions).toEqual([]);
      expect(blocked.released).toBe(1);
    }

    // A ceiling stricter than the task's run mode is Core's own refusal, reported as this
    // run's target refusal.
    const strict = await scenario({ workspaceProfile: "strict" });
    expect(strict.outcome).toEqual({ error: expect.stringContaining("plan") });
    expect(strict.outcome).toEqual({ error: expect.stringContaining("本轮没有启动") });
    expect(strict.calls).toEqual([]);
    expect(strict.released).toBe(1);

    // Cancellation during the model call stops the run on the task's model and cleans up.
    const controller = new AbortController();
    holdTargetRun = () => controller.abort(new Error("cancelled by scheduler"));
    const cancelled = await scenario({ modelKey: "conn-a" }, controller.signal);
    holdTargetRun = undefined;
    expect(cancelled.calls.map((call) => call.model)).toEqual(["model-a"]);
    expect(cancelled.outcome).not.toEqual({ result: { text: "target done", reason: "completed" } });
    expect(cancelled.released).toBe(1);
    expect(existsSync(targetFile)).toBe(false);
    await Promise.all(engines.map((engine) => engine.dispose()));
  } finally {
    holdTargetRun = undefined;
    if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = previousHome;
    rmSync(directory, { recursive: true, force: true });
  }
});
