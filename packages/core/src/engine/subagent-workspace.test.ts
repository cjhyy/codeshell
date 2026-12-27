/**
 * 工作树子代理的项目身份与发起工作区：只由可信的创建/续用流程记录，
 * 子会话保留父会话的项目和主根标识，执行根只是已核实的子工作树。
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineConfig } from "./types.js";
import type {
  SubAgentContinuation,
  SubAgentDelivery,
  SubAgentWorktree,
  TerminalReason,
} from "../types.js";
import { createSubAgentSpawner, type CreateSubAgentSpawnerDeps } from "./subagent-spawner.js";
import { parseSubAgentContinuation } from "../session/subagent-continuation.js";
import {
  createWorkspaceContext,
  legacySingleRootWorkspace,
  type WorkspaceContext,
} from "../workspace/workspace-context.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function layout() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "subagent-workspace-")));
  dirs.push(dir);
  const repo = join(dir, "repo");
  const linked = join(dir, "linked");
  const tree = join(dir, "trees", "child");
  const docs = join(dir, "docs");
  for (const path of [repo, linked, tree, docs]) mkdirSync(path, { recursive: true });
  return { dir, repo, linked, tree, docs };
}

function project(primary: string, docs?: string): WorkspaceContext {
  return createWorkspaceContext({
    projectId: "project-a",
    projectRevision: 3,
    sessionMainRootId: "root-a",
    roots: [
      { id: "root-a", path: primary, role: "primary" },
      ...(docs ? [{ id: "docs", path: docs, role: "secondary" as const }] : []),
    ],
  });
}

function continuation(worktree: SubAgentContinuation["worktree"]): SubAgentContinuation {
  return {
    version: 1,
    parentSessionId: "parent",
    agentType: null,
    description: "child",
    maxTurns: 2,
    readOnlySession: false,
    ...(worktree ? { worktree } : {}),
  };
}

function spawner(
  cwd: string,
  options: {
    created?: SubAgentWorktree;
    valid?: boolean;
    workspaceContext?: WorkspaceContext;
    projectWorkspaceContext?: WorkspaceContext;
    reason?: TerminalReason;
  },
) {
  const configs: EngineConfig[] = [];
  const deliveries: SubAgentDelivery[] = [];
  const validated: string[] = [];
  const parent = {
    llm: { provider: "openai", model: "parent", apiKey: "test" },
    cwd,
    permissionMode: "acceptEdits",
    preset: "general",
    sessionStorageDir: "/sessions",
    headless: true,
    projectTrusted: true,
    sandbox: { mode: "off", network: "deny" },
  } as EngineConfig;
  const deps: CreateSubAgentSpawnerDeps = {
    parentConfig: parent,
    parentSessionId: "parent",
    parentSandbox: parent.sandbox!,
    presetName: "general",
    cwd,
    workspaceContext: options.workspaceContext,
    projectWorkspaceContext: options.projectWorkspaceContext,
    permissionMode: "acceptEdits",
    appendParentSubagent() {},
    sessionExists: () => false,
    subAgentWorktree: {
      async create() {
        return options.created!;
      },
      async validate(at) {
        validated.push(at);
        return options.valid ?? true;
      },
      async captureDelivery() {
        return { headRef: "b".repeat(40), hasUncommittedChanges: false };
      },
    },
    recordDelivery: (_child, _parent, _worktree, delivery) => void deliveries.push(delivery),
    childRunner: {
      async runChild(config, _task, run) {
        configs.push(config);
        return {
          text: "done",
          reason: options.reason,
          sessionId: run.sessionId!,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        };
      },
    },
  };
  return { spawner: createSubAgentSpawner(deps), configs, validated, deliveries };
}

const request = (over: Record<string, unknown> = {}) => ({
  agentId: "child",
  description: "child",
  prompt: "work",
  maxTurns: 2,
  signal: new AbortController().signal,
  ...over,
});

describe("worktree child workspace", () => {
  it("records the real parent workspace root it was created from, not a capability claim", async () => {
    const f = layout();
    const alias = join(f.dir, "alias");
    symlinkSync(f.linked, alias);
    const created = {
      root: f.tree,
      repositoryRoot: f.repo,
      branch: "agent/child",
      baseRef: "a".repeat(40),
      parentWorkspaceRoot: f.docs,
    } as SubAgentWorktree;
    const { spawner: s } = spawner(alias, { created });
    const worktree = await s.prepareWorktree!("child");
    expect(worktree).toEqual({
      root: f.tree,
      repositoryRoot: f.repo,
      branch: "agent/child",
      baseRef: "a".repeat(40),
      parentWorkspaceRoot: f.linked,
    });
  });

  it("keeps the project and main root identity and runs only in the verified worktree", async () => {
    const f = layout();
    for (const cwd of [f.repo, join(f.repo, "project"), f.linked]) {
      mkdirSync(cwd, { recursive: true });
      const parent = project(cwd, f.docs);
      const {
        spawner: s,
        configs,
        validated,
      } = spawner(cwd, {
        workspaceContext: parent,
        projectWorkspaceContext: parent,
      });
      const worktree = {
        root: f.tree,
        repositoryRoot: f.repo,
        branch: "agent/child",
        baseRef: "a".repeat(40),
        parentWorkspaceRoot: cwd,
      };
      await s.spawn(request({ continuation: continuation(worktree) }));
      const child = configs[0]!;
      expect(validated).toEqual([cwd]);
      expect(child.cwd).toBe(f.tree);
      // 只有主根，标识不变，路径是子工作树：不带父端的其他挂载，也不是主仓库或父工作树。
      expect(child.workspaceContext).toEqual(
        createWorkspaceContext({
          projectId: "project-a",
          projectRevision: 3,
          sessionMainRootId: "root-a",
          roots: [{ id: "root-a", path: f.tree, role: "primary" }],
        }),
      );
    }
  });

  it("leaves an ordinary child with exactly the parent's workspace", async () => {
    const f = layout();
    const parent = project(f.repo, f.docs);
    const { spawner: s, configs } = spawner(f.repo, {
      workspaceContext: parent,
      projectWorkspaceContext: parent,
    });
    await s.spawn(request({ continuation: continuation(undefined) }));
    expect(configs[0]!.cwd).toBe(f.repo);
    expect(configs[0]!.workspaceContext).toBe(parent);
  });

  it("invents no project for a worktree child when the parent has no authoritative workspace", async () => {
    const f = layout();
    const worktree = {
      root: f.tree,
      repositoryRoot: f.repo,
      branch: "agent/child",
      baseRef: "a".repeat(40),
      parentWorkspaceRoot: f.repo,
    };
    const { spawner: s, configs } = spawner(f.repo, {
      workspaceContext: legacySingleRootWorkspace(f.repo),
    });
    await s.spawn(request({ continuation: continuation(worktree) }));
    expect(configs[0]!.cwd).toBe(f.tree);
    expect(configs[0]!.workspaceContext).toBeUndefined();
  });

  it("refuses to resume from a different parent workspace even when Git still accepts it", async () => {
    const f = layout();
    const parent = project(f.linked);
    const worktree = {
      root: f.tree,
      repositoryRoot: f.repo,
      branch: "agent/child",
      baseRef: "a".repeat(40),
      parentWorkspaceRoot: f.repo,
    };
    const { spawner: s, configs } = spawner(f.linked, {
      workspaceContext: parent,
      projectWorkspaceContext: parent,
    });
    await expect(
      s.spawn(request({ resumeSessionId: "child", continuation: continuation(worktree) })),
    ).rejects.toThrow("no longer matches");
    expect(configs).toEqual([]);
  });

  it("still requires Git validation when the recorded parent workspace matches", async () => {
    const f = layout();
    const parent = project(f.repo);
    const worktree = {
      root: f.tree,
      repositoryRoot: f.repo,
      branch: "agent/child",
      baseRef: "a".repeat(40),
      parentWorkspaceRoot: f.repo,
    };
    const { spawner: s, configs } = spawner(f.repo, {
      valid: false,
      workspaceContext: parent,
      projectWorkspaceContext: parent,
    });
    await expect(
      s.spawn(request({ resumeSessionId: "child", continuation: continuation(worktree) })),
    ).rejects.toThrow("no longer matches");
    expect(configs).toEqual([]);
  });

  it("resumes a worktree child without a recorded origin unbound, as before", async () => {
    const f = layout();
    const parent = project(f.repo);
    const worktree = {
      root: f.tree,
      repositoryRoot: f.repo,
      branch: "agent/child",
      baseRef: "a".repeat(40),
    };
    const { spawner: s, configs } = spawner(f.repo, {
      workspaceContext: parent,
      projectWorkspaceContext: parent,
    });
    await s.spawn(request({ resumeSessionId: "child", continuation: continuation(worktree) }));
    expect(configs[0]!.cwd).toBe(f.tree);
    expect(configs[0]!.workspaceContext).toBeUndefined();
  });

  it("offers a finished child's files for review even when its external write is unverified", async () => {
    const f = layout();
    const worktree = {
      root: f.tree,
      repositoryRoot: f.repo,
      branch: "agent/child",
      baseRef: "a".repeat(40),
    };
    const offered = async (reason: TerminalReason) => {
      const { spawner: s, deliveries } = spawner(f.repo, { reason });
      const result = await s.spawn(request({ continuation: continuation(worktree) }));
      expect(deliveries.map(({ id }) => id)).toEqual(result.deliveryId ? [result.deliveryId] : []);
      return deliveries.length;
    };
    expect(await offered("completed")).toBe(1);
    expect(await offered("unverified_write")).toBe(1);
    expect(await offered("model_error")).toBe(0);
  });
});

describe("persisted worktree origin", () => {
  const base = {
    root: "/trees/child",
    repositoryRoot: "/repo",
    branch: "agent/child",
    baseRef: "b".repeat(40),
  };
  it("round-trips the recorded parent workspace root", () => {
    const value = continuation({ ...base, parentWorkspaceRoot: "/repo/project" });
    expect(parseSubAgentContinuation(structuredClone(value), "parent")).toEqual(value);
    expect(parseSubAgentContinuation(continuation(base), "parent")?.worktree).toEqual(base);
  });

  it("rejects a malformed parent workspace root instead of dropping it", () => {
    for (const parentWorkspaceRoot of ["relative/path", "", 7, null])
      expect(
        parseSubAgentContinuation(
          continuation({ ...base, parentWorkspaceRoot } as never),
          "parent",
        ),
      ).toBeUndefined();
  });
});
