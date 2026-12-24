import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import {
  BUILTIN_TOOLS,
  Engine,
  EngineRuntime,
  LLMClientBase,
  ModelPool,
  registerProvider,
  ToolRegistry,
  type CreateMessageOptions,
  type EngineRuntimeOptions,
  type LLMResponse,
} from "@cjhyy/code-shell-core";
import {
  createCodingModule,
  CODING_TOOLS,
  createWorktree,
  removeWorktree,
} from "@cjhyy/code-shell-capability-coding";
import { createOffBackend, defaultSandboxConfig } from "@cjhyy/code-shell-core/internal";

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const provider = "fake-workspace-cwd";

const scenarios = new Map<
  string,
  { calls: number; responses: LLMResponse[]; beforeReply?: (options: CreateMessageOptions) => void }
>();

class FakeWorkspaceCwdClient extends LLMClientBase {
  protected initClient(): void {}

  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const scenario = scenarios.get(this.model);
    if (!scenario) throw new Error(`missing scenario ${this.model}`);
    this.recordUsage({ promptTokens: 1, completionTokens: 1, totalTokens: 2 }, options);
    if ((options.tools ?? []).length === 0) {
      return {
        text: "summary",
        toolCalls: [],
        stopReason: "stop",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    }
    const response = scenario.responses[scenario.calls] ?? {
      text: "",
      toolCalls: [],
      stopReason: "stop",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
    const active = new Set(options.tools!.map((tool) => tool.name));
    const discovered = new Set<string>();
    for (const message of options.messages) {
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (block.type !== "tool_result" || !block.tool_use_id?.startsWith("load-workspace-tools-"))
          continue;
        expect(block.is_error).not.toBe(true);
        expect(typeof block.content).toBe("string");
        const definitions = (block.content as string)
          .split("\n")
          .filter((line) => line.startsWith("{"))
          .map((line) => JSON.parse(line));
        expect(definitions.length).toBeGreaterThan(0);
        for (const definition of definitions) {
          expect(definition.inputSchema.type).toBe("object");
          expect(active.has(definition.name)).toBe(false);
          discovered.add(definition.name);
        }
      }
    }
    const missing = response.toolCalls.filter(
      (call) => !active.has(call.toolName) && !discovered.has(call.toolName),
    );
    if (missing.length) {
      return {
        text: "",
        toolCalls: [
          {
            id: `load-workspace-tools-${scenario.calls}`,
            toolName: "ToolSearch",
            args: { query: `select:${missing.map((call) => call.toolName).join(",")}` },
          },
        ],
        stopReason: "tool_use",
      };
    }
    scenario.beforeReply?.(options);
    scenario.calls++;
    return response;
  }
}

registerProvider(provider, FakeWorkspaceCwdClient);

class CapturingRuntime extends EngineRuntime {
  readonly sandboxCwds: string[] = [];

  constructor() {
    super({
      modelPool: new ModelPool(),
      toolRegistry: new ToolRegistry({ toolCatalog: [...BUILTIN_TOOLS, ...CODING_TOOLS] }),
      settings: {} as EngineRuntimeOptions["settings"],
      mcpPool: { disconnectAll: async () => {} } as EngineRuntimeOptions["mcpPool"],
      costTracker: {} as EngineRuntimeOptions["costTracker"],
    });
  }

  override async resolveSandbox(
    config: Parameters<EngineRuntime["resolveSandbox"]>[0],
    cwd: string,
  ): ReturnType<EngineRuntime["resolveSandbox"]> {
    void config;
    this.sandboxCwds.push(cwd);
    return createOffBackend();
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8" }).trim();
}

function uniqueModel(name: string): string {
  return `${provider}-${name}-${Date.now()}-${Math.random()}`;
}

function toolUse(
  toolCalls: Array<{ id: string; toolName: string; args: Record<string, unknown> }>,
): LLMResponse {
  return {
    text: "",
    toolCalls,
    stopReason: "tool_use",
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  };
}

function stop(): LLMResponse {
  return {
    text: "",
    toolCalls: [],
    stopReason: "stop",
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  };
}

describe("Engine workspace cwd resolution", () => {
  let testRoot: string;
  let repo: string;
  let sessions: string;

  beforeEach(() => {
    testRoot = mkdtempSync(join(tmpdir(), "cs-engine-ws-"));
    repo = join(testRoot, "repo");
    sessions = join(testRoot, "sessions");
    mkdirSync(repo, { recursive: true });
    mkdirSync(sessions, { recursive: true });
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "t@t.t"]);
    git(repo, ["config", "user.name", "t"]);
    writeFileSync(join(repo, "f.txt"), "x\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "init"]);
  });

  afterEach(() => {
    rmSync(testRoot, { recursive: true, force: true });
  });

  test("Agent worktree and AgentSendInput run in the same isolated checkout", async () => {
    const model = uniqueModel("agent-worktree");
    const createEngine = () =>
      new Engine({
        modules: [createCodingModule()],
        llm: { provider, model, apiKey: "test" } as never,
        cwd: repo,
        sessionStorageDir: sessions,
        headless: true,
        permissionMode: "bypassPermissions",
        preset: "terminal-coding",
        sandbox: defaultSandboxConfig("off"),
      });
    const parent = createEngine();
    const restarted = createEngine();
    let agentId: string | undefined;
    let deliveryId: string | undefined;
    let agentText = "";
    try {
      scenarios.set(model, {
        calls: 0,
        responses: [
          toolUse([
            {
              id: "isolated-child",
              toolName: "Agent",
              args: {
                description: "edit a file",
                prompt: "Edit the fixture",
                isolation: "worktree",
              },
            },
          ]),
          toolUse([{ id: "edit-1", toolName: "Bash", args: { command: "printf child > f.txt" } }]),
          stop(),
          stop(),
        ],
      });
      await parent.run("Launch an isolated agent", {
        sessionId: "parent-isolate",
        onStream: (event) => {
          if (event.type === "agent_start") agentId = event.agentId;
          if (event.type === "agent_end") {
            deliveryId = event.delivery?.id;
            agentText = event.text ?? "";
          }
        },
      });
      expect(agentId).toBeDefined();
      expect(deliveryId).toBeDefined();
      // The child left its edit uncommitted; the parent is told it is not delivered.
      expect(agentText).toContain("Uncommitted changes remain in the worktree");
      await parent.dispose();
      const worktree = restarted.getSessionManager().getSessionWorkspace(agentId!)!;
      expect(worktree.kind).toBe("worktree");
      expect(
        restarted.getSessionManager().readSubAgentDelivery("parent-isolate", agentId!, deliveryId!),
      ).toMatchObject({
        root: worktree.root,
        headRef: git(repo, ["rev-parse", "HEAD"]),
        hasUncommittedChanges: true,
      });
      expect(readFileSync(join(worktree.root, "f.txt"), "utf8")).toBe("child");
      expect(readFileSync(join(repo, "f.txt"), "utf8")).toBe("x\n");

      scenarios.set(model, {
        calls: 0,
        responses: [
          toolUse([
            {
              id: "resume-isolated-child",
              toolName: "AgentSendInput",
              args: { agent_id: agentId, prompt: "Append to the fixture" },
            },
          ]),
          toolUse([
            { id: "edit-2", toolName: "Bash", args: { command: "printf followup >> f.txt" } },
          ]),
          stop(),
          stop(),
        ],
      });
      await restarted.run("Follow up on the same work", { sessionId: "parent-isolate" });
      expect(readFileSync(join(worktree.root, "f.txt"), "utf8")).toBe("childfollowup");
      const manager = restarted.getSessionManager();
      const deliveries = manager.readSessionState(agentId!)!.subAgentDeliveries;
      expect(deliveries).toHaveLength(2);
      for (const mutation of ["branch", "missing"]) {
        if (mutation === "branch") git(worktree.root, ["switch", "-qc", "other"]);
        else renameSync(worktree.root, join(testRoot, "saved"));
        scenarios.set(model, {
          calls: 0,
          responses: [
            toolUse([
              {
                id: "retry-" + mutation,
                toolName: "AgentSendInput",
                args: { agent_id: agentId, prompt: "Retry" },
              },
            ]),
            stop(),
          ],
        });
        const results: string[] = [];
        await restarted.run("Retry on the child", {
          sessionId: "parent-isolate",
          onStream(event) {
            if (event.type === "tool_result") results.push(JSON.stringify(event));
          },
        });
        expect(results.join(" ")).toContain("worktree is unavailable");
        expect(manager.readSessionState(agentId!)!.subAgentDeliveries).toEqual(deliveries);
        expect(manager.getSessionWorkspace(agentId!)?.root).toBe(worktree.root);
      }
      expect(readFileSync(join(testRoot, "saved", "f.txt"), "utf8")).toBe("childfollowup");
      expect(readFileSync(join(repo, "f.txt"), "utf8")).toBe("x\n");
    } finally {
      await parent.dispose();
      await restarted.dispose();
      scenarios.delete(model);
    }
  });

  for (const outcome of ["failure", "abort"]) {
    test(
      "native child retains edits without delivery on " + outcome,
      async () => {
        const model = uniqueModel("interrupted-child");
        const engine = new Engine({
          modules: [createCodingModule()],
          llm: { provider, model, apiKey: "test" } as never,
          cwd: repo,
          sessionStorageDir: sessions,
          headless: true,
          permissionMode: "bypassPermissions",
          preset: "terminal-coding",
          sandbox: defaultSandboxConfig("off"),
        });
        const controller = new AbortController();
        let child: string | undefined;
        let interrupted = false;
        const delivered: string[] = [];
        scenarios.set(model, {
          calls: 0,
          responses: [
            toolUse([
              {
                id: "create",
                toolName: "Agent",
                args: { description: "edit", prompt: "Edit", isolation: "worktree" },
              },
            ]),
            toolUse([
              { id: "write", toolName: "Bash", args: { command: "printf retained > f.txt" } },
            ]),
            stop(),
            stop(),
          ],
          beforeReply(options) {
            if (
              !options.messages.some(
                (m) =>
                  Array.isArray(m.content) &&
                  m.content.some((b) => b.type === "tool_result" && b.tool_use_id === "write"),
              )
            )
              return;
            interrupted = true;
            if (outcome === "abort") controller.abort();
            else throw new Error("fixture model unavailable");
          },
        });
        try {
          await engine.run("Run a child", {
            sessionId: "parent-" + outcome,
            signal: controller.signal,
            onStream(event) {
              if (event.type === "agent_start") child = event.agentId;
              if (event.type === "agent_end" && event.delivery) delivered.push(event.delivery.id);
            },
          });
          expect(interrupted).toBe(true);
          expect(child).toBeDefined();
          const manager = engine.getSessionManager();
          const workspace = manager.getSessionWorkspace(child!)!;
          expect(workspace.kind).toBe("worktree");
          expect(readFileSync(join(workspace.root, "f.txt"), "utf8")).toBe("retained");
          expect(readFileSync(join(repo, "f.txt"), "utf8")).toBe("x\n");
          expect(delivered).toEqual([]);
          expect(manager.readSessionState(child!)!.subAgentDeliveries ?? []).toEqual([]);
        } finally {
          scenarios.delete(model);
          await engine.dispose();
        }
      },
      30000,
    );
  }

  test.skipIf(process.platform !== "darwin")(
    "a sandboxed worktree Agent commits on its own branch and delivers the commit",
    async () => {
      const model = uniqueModel("agent-worktree-sandboxed");
      const engine = new Engine({
        modules: [createCodingModule()],
        llm: { provider, model, apiKey: "test" } as never,
        cwd: repo,
        sessionStorageDir: sessions,
        headless: true,
        permissionMode: "bypassPermissions",
        preset: "terminal-coding",
        sandbox: defaultSandboxConfig("seatbelt"),
      });
      const base = git(repo, ["rev-parse", "HEAD"]);
      let agentId: string | undefined;
      let deliveryId: string | undefined;
      let agentText = "";
      try {
        scenarios.set(model, {
          calls: 0,
          responses: [
            toolUse([
              {
                id: "sandboxed-child",
                toolName: "Agent",
                args: { description: "edit", prompt: "Edit", isolation: "worktree" },
              },
            ]),
            toolUse([
              {
                id: "commit-1",
                toolName: "Bash",
                args: { command: "printf child > f.txt && git add -A && git commit -qm child" },
              },
            ]),
            stop(),
            stop(),
          ],
        });
        await engine.run("Launch a sandboxed isolated agent", {
          sessionId: "parent-sandboxed",
          onStream: (event) => {
            if (event.type === "agent_start") agentId = event.agentId;
            if (event.type === "agent_end") {
              deliveryId = event.delivery?.id;
              agentText = event.text ?? "";
            }
          },
        });
        const worktree = engine.getSessionManager().getSessionWorkspace(agentId!)!;
        const delivery = engine
          .getSessionManager()
          .readSubAgentDelivery("parent-sandboxed", agentId!, deliveryId!);
        expect(delivery?.headRef).toBe(git(worktree.root, ["rev-parse", "HEAD"]));
        expect(delivery?.headRef).not.toBe(base);
        expect(delivery?.hasUncommittedChanges).toBe(false);
        expect(agentText).not.toContain("Uncommitted changes remain");
        expect(git(worktree.root, ["log", "-1", "--format=%s"])).toBe("child");
        expect(git(repo, ["rev-parse", "HEAD"])).toBe(base);
      } finally {
        await engine.dispose();
        scenarios.delete(model);
      }
    },
  );

  test("resumed tools run from the persisted SessionWorkspace root", async () => {
    const model = uniqueModel("resume");
    scenarios.set(model, {
      calls: 0,
      responses: [toolUse([{ id: "pwd-1", toolName: "Bash", args: { command: "pwd" } }]), stop()],
    });
    const engine = new Engine({
      modules: [createCodingModule()],
      llm: { provider, model, apiKey: "test" } as never,
      cwd: repo,
      sessionStorageDir: sessions,
      headless: true,
      permissionMode: "bypassPermissions",
      preset: "terminal-coding",
    });
    (engine as any).hooks.clear();
    const session = engine.getSessionManager().create(repo, model, provider, "resume-ws");
    const wt = await createWorktree(repo, "resume-ws", "resume-ws");
    session.state.workspace = {
      root: wt.worktreePath,
      kind: "worktree",
      worktree: {
        path: wt.worktreePath,
        branch: wt.worktreeBranch,
        baseRef: wt.originalBranch ?? "HEAD",
        createdBy: "codeshell",
      },
    };
    engine.getSessionManager().saveState(session.state);
    const toolResults: string[] = [];

    await engine.run("where am I?", {
      sessionId: "resume-ws",
      onStream: (event) => {
        if (event.type === "tool_result" && event.result.result) {
          toolResults.push(event.result.result);
        }
      },
    });

    expect(toolResults.join("\n")).toContain(wt.worktreePath);
    removeWorktree(wt.worktreePath, true, { force: true });
    scenarios.delete(model);
  });

  test("EnterWorktree updates live session state so end-of-turn save keeps the switched workspace", async () => {
    const model = uniqueModel("enter-persist");
    scenarios.set(model, {
      calls: 0,
      responses: [
        toolUse([{ id: "enter-1", toolName: "EnterWorktree", args: { target: "persist" } }]),
        stop(),
      ],
    });
    const engine = new Engine({
      modules: [createCodingModule()],
      llm: { provider, model, apiKey: "test" } as never,
      cwd: repo,
      sessionStorageDir: sessions,
      headless: true,
      permissionMode: "bypassPermissions",
      preset: "terminal-coding",
    });
    (engine as any).hooks.clear();

    await engine.run("switch to a worktree", { sessionId: "enterpersist123" });

    const workspace = engine.getSessionManager().getSessionWorkspace("enterpersist123");
    expect(workspace?.kind).toBe("worktree");
    expect(workspace?.root).toContain(join(".worktrees", "persist-enterper"));
    expect(existsSync(workspace!.root)).toBe(true);

    removeWorktree(workspace!.root, true, { force: true });
    scenarios.delete(model);
  });

  test("ExitWorktree(discard) updates live session state so end-of-turn save does not point at the removed worktree", async () => {
    const model = uniqueModel("exit-persist");
    scenarios.set(model, {
      calls: 0,
      responses: [
        toolUse([{ id: "exit-1", toolName: "ExitWorktree", args: { action: "discard" } }]),
        stop(),
      ],
    });
    const engine = new Engine({
      modules: [createCodingModule()],
      llm: { provider, model, apiKey: "test" } as never,
      cwd: repo,
      sessionStorageDir: sessions,
      headless: true,
      permissionMode: "bypassPermissions",
      preset: "terminal-coding",
    });
    (engine as any).hooks.clear();
    const session = engine.getSessionManager().create(repo, model, provider, "exitdiscard123");
    const wt = await createWorktree(repo, "discard-run", "exitdiscard123");
    session.state.workspace = {
      root: wt.worktreePath,
      kind: "worktree",
      worktree: {
        path: wt.worktreePath,
        branch: wt.worktreeBranch,
        baseRef: wt.originalBranch ?? "HEAD",
        createdBy: "codeshell",
      },
    };
    engine.getSessionManager().saveState(session.state);

    await engine.run("discard the worktree", { sessionId: "exitdiscard123" });

    expect(existsSync(wt.worktreePath)).toBe(false);
    expect(engine.getSessionManager().getSessionWorkspace("exitdiscard123")).toEqual({
      root: repo,
      kind: "main",
    });
    scenarios.delete(model);
  });

  test("in-turn workspace switch keeps current tools on the old cwd and takes effect next turn", async () => {
    const model = uniqueModel("next-turn");
    scenarios.set(model, {
      calls: 0,
      responses: [
        toolUse([
          { id: "enter-1", toolName: "EnterWorktree", args: { target: "boundary" } },
          { id: "pwd-same-turn", toolName: "Bash", args: { command: "pwd" } },
        ]),
        stop(),
        toolUse([{ id: "pwd-next-turn", toolName: "Bash", args: { command: "pwd" } }]),
        stop(),
      ],
    });
    const runtime = new CapturingRuntime();
    const engine = new Engine({
      modules: [createCodingModule()],
      llm: { provider, model, apiKey: "test" } as never,
      cwd: repo,
      sessionStorageDir: sessions,
      headless: true,
      permissionMode: "bypassPermissions",
      preset: "terminal-coding",
      runtime,
    });
    (engine as any).hooks.clear();
    const firstRunResults: Array<{ toolName: string; result?: string }> = [];

    await engine.run("switch then inspect cwd", {
      sessionId: "boundary-session",
      onStream: (event) => {
        if (event.type === "tool_result") {
          firstRunResults.push({
            toolName: event.result.toolName,
            result: event.result.result,
          });
        }
      },
    });

    const switchResult = firstRunResults.find((r) => r.toolName === "EnterWorktree")?.result ?? "";
    const sameTurnPwd = firstRunResults.find((r) => r.toolName === "Bash")?.result ?? "";
    const expectedWorktree = engine
      .getSessionManager()
      .getSessionWorkspace("boundary-session")!.root;
    const mainRoot = git(repo, ["rev-parse", "--show-toplevel"]);
    expect(switchResult).toContain("next turn");
    expect(switchResult).toContain("CURRENT turn");
    expect(sameTurnPwd).toContain(mainRoot);
    expect(sameTurnPwd).not.toContain(expectedWorktree);

    const secondRunResults: Array<{ toolName: string; result?: string }> = [];
    await engine.run("inspect cwd next turn", {
      sessionId: "boundary-session",
      onStream: (event) => {
        if (event.type === "tool_result") {
          secondRunResults.push({
            toolName: event.result.toolName,
            result: event.result.result,
          });
        }
      },
    });

    const nextTurnPwd = secondRunResults.find((r) => r.toolName === "Bash")?.result ?? "";
    expect(nextTurnPwd).toContain(expectedWorktree);
    expect(runtime.sandboxCwds).toEqual([repo, expectedWorktree]);

    removeWorktree(expectedWorktree, true, { force: true });
    scenarios.delete(model);
  });

  test("SwitchSessionWorkspace bridge switch takes effect on the next turn", async () => {
    const model = uniqueModel("bridge-next-turn");
    scenarios.set(model, {
      calls: 0,
      responses: [
        toolUse([
          { id: "switch-1", toolName: "SwitchSessionWorkspace", args: { target: "bridge" } },
          { id: "pwd-same-turn", toolName: "Bash", args: { command: "pwd" } },
        ]),
        stop(),
        toolUse([{ id: "pwd-next-turn", toolName: "Bash", args: { command: "pwd" } }]),
        stop(),
      ],
    });
    const wt = await createWorktree(repo, "bridge", "bridge-session");
    const runtime = new CapturingRuntime();
    const engine = new Engine({
      modules: [createCodingModule()],
      llm: { provider, model, apiKey: "test" } as never,
      cwd: repo,
      sessionStorageDir: sessions,
      headless: true,
      permissionMode: "bypassPermissions",
      preset: "terminal-coding",
      enabledBuiltinTools: ["SwitchSessionWorkspace"],
      runtime,
    });
    engine.setWorkspaceBridge({
      switch: async (target) => {
        expect(target).toBe("bridge");
        return {
          root: wt.worktreePath,
          kind: "worktree",
          worktree: {
            path: wt.worktreePath,
            branch: wt.worktreeBranch,
            baseRef: wt.originalBranch ?? "HEAD",
            createdBy: "codeshell",
          },
        };
      },
    });
    (engine as any).hooks.clear();
    const firstRunResults: Array<{ toolName: string; result?: string }> = [];

    await engine.run("switch through bridge then inspect cwd", {
      sessionId: "bridge-session",
      onStream: (event) => {
        if (event.type === "tool_result") {
          firstRunResults.push({
            toolName: event.result.toolName,
            result: event.result.result,
          });
        }
      },
    });

    const switchResult =
      firstRunResults.find((r) => r.toolName === "SwitchSessionWorkspace")?.result ?? "";
    const sameTurnPwd = firstRunResults.find((r) => r.toolName === "Bash")?.result ?? "";
    expect(switchResult).toContain("next turn");
    expect(sameTurnPwd).toContain(repo);
    expect(sameTurnPwd).not.toContain(wt.worktreePath);

    const secondRunResults: Array<{ toolName: string; result?: string }> = [];
    await engine.run("inspect bridge cwd next turn", {
      sessionId: "bridge-session",
      onStream: (event) => {
        if (event.type === "tool_result") {
          secondRunResults.push({
            toolName: event.result.toolName,
            result: event.result.result,
          });
        }
      },
    });

    const nextTurnPwd = secondRunResults.find((r) => r.toolName === "Bash")?.result ?? "";
    expect(nextTurnPwd).toContain(wt.worktreePath);
    expect(runtime.sandboxCwds.at(-1)).toBe(wt.worktreePath);

    removeWorktree(wt.worktreePath, true, { force: true });
    scenarios.delete(model);
  });

  test("releaseSessionWorkspace resets the active in-memory session bundle to main", async () => {
    const model = uniqueModel("active-release");
    scenarios.set(model, { calls: 0, responses: [stop()] });
    const engine = new Engine({
      modules: [createCodingModule()],
      llm: { provider, model, apiKey: "test" } as never,
      cwd: repo,
      sessionStorageDir: sessions,
      headless: true,
      permissionMode: "bypassPermissions",
      preset: "terminal-coding",
    });
    (engine as any).hooks.clear();
    const bundle = engine.getSessionManager().create(repo, model, provider, "active-release");
    const wt = await createWorktree(repo, "active-release", "active-release");
    bundle.state.workspace = {
      root: wt.worktreePath,
      kind: "worktree",
      worktree: {
        path: wt.worktreePath,
        branch: wt.worktreeBranch,
        baseRef: wt.originalBranch ?? "HEAD",
        createdBy: "codeshell",
      },
    };
    engine.getSessionManager().saveState(bundle.state);
    (engine as any).activeRunSession = bundle;

    const released = engine.releaseSessionWorkspace("active-release");

    expect(released).toEqual({ root: repo, kind: "main" });
    expect(bundle.state.workspace).toEqual({ root: repo, kind: "main" });
    expect(engine.getSessionManager().getSessionWorkspace("active-release")).toEqual({
      root: repo,
      kind: "main",
    });
    (engine as any).activeRunSession = null;
    removeWorktree(wt.worktreePath, true, { force: true });
    scenarios.delete(model);
  });
});
