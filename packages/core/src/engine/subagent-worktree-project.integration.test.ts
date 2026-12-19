/**
 * 真实父子 Engine、原生 Agent 工具和临时 Git 仓库：父会话分别在主仓库根、仓库子目录、
 * 另一棵工作树中，生成普通子和工作树子，再经 AgentSendInput 续用工作树子。
 * 模型是离线替身；Git 能力只是测试内的最小实现，不引入可选的 Coding 包。
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Engine } from "./engine.js";
import { initialToolsFixtureModule } from "./initial-tools-preset.fixture.js";
import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import type { CreateMessageOptions } from "../llm/types.js";
import type { LLMResponse, SessionState, SubAgentWorktree } from "../types.js";
import { SessionManager } from "../session/session-manager.js";
import { agentSendInputTool, agentTool } from "../tool-system/builtin/agent.js";
import { createWorkspaceContext } from "../workspace/workspace-context.js";

const provider = "offline-subagent-worktree-project";
const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
let probeCalls = 0;
class Stub extends LLMClientBase {
  protected initClient(): void {}
  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const start =
      options.requestVisible !== false &&
      probeCalls === 0 &&
      !!options.tools?.some((tool) => tool.name === "SpawnProbe");
    if (start) probeCalls++;
    const result: LLMResponse = start
      ? {
          text: "",
          toolCalls: [{ id: "spawn", toolName: "SpawnProbe", args: {} }],
          stopReason: "tool_use",
          usage,
        }
      : { text: "finished", toolCalls: [], stopReason: "stop", usage };
    this.recordUsage(usage, options);
    return result;
  }
}
registerProvider(provider, Stub);

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe", encoding: "utf8" }).trim();
const mainRoot = (cwd: string) =>
  realpathSync(dirname(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")));

/** 测试内的 Git 工作树能力：创建和核实都真实执行 Git。 */
function gitWorktrees(dir: string) {
  return {
    async create(cwd: string, agentId: string): Promise<SubAgentWorktree> {
      const repositoryRoot = mainRoot(cwd);
      const baseRef = git(cwd, "rev-parse", "--verify", "HEAD^{commit}");
      const root = join(dir, "trees", agentId);
      const branch = `agent/${agentId}`;
      git(repositoryRoot, "worktree", "add", "-q", "-b", branch, root, baseRef);
      return { root: realpathSync(root), repositoryRoot, branch, baseRef };
    },
    async validate(cwd: string, worktree: SubAgentWorktree) {
      try {
        return (
          mainRoot(cwd) === worktree.repositoryRoot &&
          mainRoot(worktree.root) === worktree.repositoryRoot &&
          realpathSync(git(worktree.root, "rev-parse", "--show-toplevel")) === worktree.root &&
          git(worktree.root, "rev-parse", "--abbrev-ref", "HEAD") === worktree.branch
        );
      } catch {
        return false;
      }
    },
  };
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture(layout: "root" | "subdir" | "linked") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `subagent-tree-${layout}-`)));
  const repo = join(dir, "repo");
  const sessions = join(dir, "sessions");
  const docs = join(dir, "docs");
  for (const path of [repo, sessions, docs]) mkdirSync(path);
  git(repo, "init", "-q", "-b", "main");
  git(
    repo,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=noreply@example.invalid",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "fixture",
  );
  const cwd =
    layout === "root" ? repo : layout === "subdir" ? join(repo, "project") : join(dir, "linked");
  if (layout === "subdir") mkdirSync(cwd);
  if (layout === "linked") git(repo, "worktree", "add", "-q", "-b", "linked", cwd, "HEAD");
  const previous = process.env.CODE_SHELL_AGENT_BG_MS;
  process.env.CODE_SHELL_AGENT_BG_MS = "0";
  const offline = spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("offline-only");
  });
  cleanups.push(() => {
    offline.mockRestore();
    if (previous === undefined) delete process.env.CODE_SHELL_AGENT_BG_MS;
    else process.env.CODE_SHELL_AGENT_BG_MS = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, repo, sessions, docs, cwd, offline };
}

async function runParent(
  f: ReturnType<typeof fixture>,
  options: { bound: boolean; probe: (ctx: unknown) => Promise<string> },
) {
  const mod = initialToolsFixtureModule(["SpawnProbe"]);
  mod.engine!.sessionWorkspace = {
    subAgentWorktree: gitWorktrees(f.dir),
    validateRoot: async () => true,
    branchExists: async () => false,
  };
  const engine = new Engine({
    llm: { provider, model: `${provider}-${f.cwd}`, apiKey: "offline" },
    modules: [mod],
    cwd: f.cwd,
    ...(options.bound && {
      workspaceContext: createWorkspaceContext({
        projectId: "project-a",
        projectRevision: 1,
        sessionMainRootId: "root-a",
        roots: [
          { id: "root-a", path: f.cwd, role: "primary" },
          { id: "docs", path: f.docs, role: "secondary" },
        ],
      }),
    }),
    projectTrusted: true,
    sessionStorageDir: f.sessions,
    settingsScope: "isolated",
    customSystemPrompt: "Fixture.",
    headless: true,
    maxTurns: 3,
    permissionMode: "bypassPermissions",
    enabledBuiltinTools: [],
  } as never);
  cleanups.push(() => engine.dispose());
  let report = "";
  engine.registerCustomTool(
    {
      name: "SpawnProbe",
      description: "Run a child",
      inputSchema: { type: "object", properties: {} },
      source: "builtin",
      permissionDefault: "allow",
    } as never,
    async (_args: unknown, ctx: unknown) => (report = await options.probe(ctx)),
  );
  probeCalls = 0;
  const result = await engine.run("Fixture.", {
    sessionId: "parent",
    clientMessageId: `m-${Date.now()}`,
  });
  expect(result.reason).toBe("completed");
  expect(report.startsWith("Error")).toBe(false);
  return report;
}

const childIds = (sessions: string) =>
  readdirSync(sessions).filter((id) => id !== "parent" && !id.startsWith("."));
const stateOf = (sessions: string, id: string) =>
  new SessionManager(sessions).readSessionState(id) as SessionState;

describe("native child project identity", () => {
  for (const layout of ["root", "subdir", "linked"] as const) {
    test(`${layout}: an ordinary child shares the parent's workspace and project`, async () => {
      const f = fixture(layout);
      await runParent(f, {
        bound: true,
        probe: (ctx) => agentTool({ description: "fixture", prompt: "finish" }, ctx as never),
      });
      const [id] = childIds(f.sessions);
      const child = stateOf(f.sessions, id!);
      expect(child.project).toEqual({ projectId: "project-a", mainRootId: "root-a" });
      expect(child.cwd).toBe(f.cwd);
      expect(child.workspace).toEqual({ root: f.cwd, kind: "main" });
      expect(child.subAgentContinuation?.worktree).toBeUndefined();
      expect(f.offline).not.toHaveBeenCalled();
    }, 30_000);

    test(`${layout}: a worktree child keeps the project, records its origin and resumes`, async () => {
      const f = fixture(layout);
      await runParent(f, {
        bound: true,
        probe: (ctx) =>
          agentTool(
            { description: "fixture", prompt: "finish", isolation: "worktree" },
            ctx as never,
          ),
      });
      const [id] = childIds(f.sessions);
      const child = stateOf(f.sessions, id!);
      const tree = child.subAgentContinuation!.worktree!;
      expect(child.project).toEqual({ projectId: "project-a", mainRootId: "root-a" });
      // 状态里 cwd 是 Git 主仓库，执行根是子工作树；发起工作区是父会话真实所在的目录。
      expect(child.cwd).toBe(f.repo);
      expect(tree.repositoryRoot).toBe(f.repo);
      expect(child.workspace?.kind).toBe("worktree");
      expect(child.workspace?.root).toBe(tree.root);
      expect(tree.parentWorkspaceRoot).toBe(f.cwd);
      expect([f.repo, f.cwd, f.docs]).not.toContain(tree.root);

      // 进程重启后的续用：读回落盘的续用记录，原记录和项目身份不变。
      const resumed = await runParent(f, {
        bound: true,
        probe: (ctx) => agentSendInputTool({ agent_id: id!, prompt: "again" }, ctx as never),
      });
      expect(resumed).toContain("finished");
      const after = stateOf(f.sessions, id!);
      expect(after.subAgentContinuation).toEqual(child.subAgentContinuation);
      expect(after.project).toEqual(child.project);
      expect(after.workspace).toEqual(child.workspace);
      expect(childIds(f.sessions)).toEqual([id!]);
      expect(f.offline).not.toHaveBeenCalled();
    }, 30_000);
  }

  test("a worktree child of a parent without an authoritative workspace stays unbound", async () => {
    const f = fixture("subdir");
    await runParent(f, {
      bound: false,
      probe: (ctx) =>
        agentTool(
          { description: "fixture", prompt: "finish", isolation: "worktree" },
          ctx as never,
        ),
    });
    const [id] = childIds(f.sessions);
    const child = stateOf(f.sessions, id!);
    expect(stateOf(f.sessions, "parent").project).toBeUndefined();
    expect(child.project).toBeUndefined();
    expect(child.subAgentContinuation?.worktree?.parentWorkspaceRoot).toBe(f.cwd);
  }, 30_000);
});
