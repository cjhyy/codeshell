import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewWorkspace } from "./review-service.js";

type SharedElectronMockState = {
  sessions?: Map<
    string,
    { session: Electron.Session; onFromPartition?: (partition: string) => void }
  >;
  openExternal?: (...args: unknown[]) => Promise<void>;
  openPath?: (...args: unknown[]) => Promise<string>;
  showItemInFolder?: (...args: unknown[]) => void;
};

const electronMockGlobal = globalThis as typeof globalThis & {
  __codeshellElectronMockState?: SharedElectronMockState;
};

// Bun keeps the first Electron mock's exports for later suites. Review can run
// before credential and theme tests, so preserve their shared session contract.
mock.module("electron", () => ({
  session: {
    fromPartition(partition: string) {
      const entry = electronMockGlobal.__codeshellElectronMockState?.sessions?.get(partition);
      entry?.onFromPartition?.(partition);
      return (
        entry?.session ??
        ({
          cookies: { get: async () => [], set: async () => undefined },
          clearStorageData: async () => undefined,
        } satisfies Pick<Electron.Session, "clearStorageData"> & {
          cookies: Pick<Electron.Cookies, "get" | "set">;
        })
      );
    },
  },
  shell: {
    openExternal: (...args: unknown[]) =>
      electronMockGlobal.__codeshellElectronMockState?.openExternal?.(...args) ?? Promise.resolve(),
    showItemInFolder: (...args: unknown[]) =>
      electronMockGlobal.__codeshellElectronMockState?.showItemInFolder?.(...args),
    openPath: (...args: unknown[]) =>
      electronMockGlobal.__codeshellElectronMockState?.openPath?.(...args) ?? Promise.resolve(""),
  },
}));

const { ReviewService } = await import("./review-service.js");

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "CodeShell Test",
  GIT_AUTHOR_EMAIL: "codeshell@example.test",
  GIT_COMMITTER_NAME: "CodeShell Test",
  GIT_COMMITTER_EMAIL: "codeshell@example.test",
};

let fixtureRoot: string;

beforeEach(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "codeshell-review-"));
});

afterEach(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

function repo(name: string, relativeFile = "src/shared.ts"): string {
  const root = join(fixtureRoot, name);
  mkdirSync(join(root, "src"), { recursive: true });
  git(root, ["init", "-q"]);
  writeFileSync(join(root, relativeFile), `export const value = "${name}";\n`);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "initial"]);
  writeFileSync(join(root, relativeFile), `export const value = "${name}-changed";\n`);
  return realpathSync(root);
}

function workspace(
  roots: Array<{ id: string; path: string; role?: "primary" | "secondary" }>,
  options: { projectId?: string | null; mainRootId?: string } = {},
): ReviewWorkspace {
  return {
    projectId: options.projectId === undefined ? "project-1" : options.projectId,
    mainRootId: options.mainRootId ?? roots[0]!.id,
    roots: roots.map((root, index) => ({
      ...root,
      role: root.role ?? (index === 0 ? "primary" : "secondary"),
    })),
  };
}

test("a task delivery reads the fixed child range through the authorized parent repository", async () => {
  const root = repo("parent");
  git(root, ["restore", "."]);
  const archive = "docs/audit-fixture/evidence";
  mkdirSync(join(root, archive), { recursive: true });
  for (let i = 0; i < 24; i++) writeFileSync(join(root, archive, `old-${i}.json`), "{}\n");
  writeFileSync(join(root, archive, "continued.json"), "keep this file\n");
  writeFileSync(join(root, archive, "moved.txt"), "this archived evidence was moved\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "baseline fixtures"]);
  const baseRef = git(root, ["rev-parse", "HEAD"]);
  const child = join(fixtureRoot, "delivery-worktree");
  git(root, ["worktree", "add", "-qb", "fixture-delivery", child]);
  writeFileSync(join(child, "src/shared.ts"), "export const deliveredChange = true;\n");
  git(child, ["commit", "-qam", "implementation"]);
  for (let i = 0; i < 24; i++) rmSync(join(child, archive, `old-${i}.json`));
  writeFileSync(join(child, archive, "continued.json"), "keep this changed file\n");
  git(child, ["mv", join(archive, "moved.txt"), "retained-evidence.txt"]);
  writeFileSync(join(child, "README.md"), "last commit includes docs\n");
  git(child, ["add", "."]);
  git(child, ["commit", "-qm", "delivery docs and archive"]);
  const headRef = git(child, ["rev-parse", "HEAD"]);
  // Refresh must keep the chosen delivery after the child branch advances.
  writeFileSync(join(child, "src/latest.ts"), "export const futureChange = true;\n");
  git(child, ["add", "."]);
  git(child, ["commit", "-qm", "future changes"]);
  expect(git(root, ["status", "--porcelain"])).toBe("");

  const id = "A".repeat(21);
  const selection = { kind: "delivery", childSessionId: "child", deliveryId: id } as const;
  const readDelivery = (sessionId: string, childId: string, deliveryId: string) =>
    sessionId === "parent" && childId === "child" && deliveryId === id
      ? {
          id,
          root: child,
          branch: "fixture-delivery",
          repositoryRoot: root,
          baseRef,
          headRef,
          hasUncommittedChanges: false,
        }
      : undefined;
  const options = {
    resolveWorkspace: async () => workspace([{ id: "root", path: root }]),
    readDelivery,
    readDriveDelivery: (sessionId: string, jobId: string, startedAt: number) =>
      jobId === "cc-fixture" && startedAt === 123
        ? readDelivery(sessionId, "child", id)
        : undefined,
  };
  const service = new ReviewService(options);
  const delivered = (await service.getDiff("parent", selection)).repositories[0]!;
  expect(delivered.delivery).toMatchObject({ worktree: child, baseRef, headRef, totalFiles: 28 });
  expect(delivered.diff).toContain("deliveredChange");
  expect(delivered.diff).toContain("last commit includes docs");
  expect(delivered.diff).toContain("keep this changed file");
  expect(delivered.diff).toContain("rename to retained-evidence.txt");
  // A review shows everything the delivery changed, deletions under any path included.
  for (let i = 0; i < 24; i++) expect(delivered.diff).toContain(`${archive}/old-${i}.json`);
  expect(delivered.diff).not.toContain("futureChange");
  const external = { kind: "drive-delivery", jobId: "cc-fixture", startedAt: 123 } as const;
  const filtered = (
    await service.getDiff("parent", {
      ...selection,
      page: { filter: "exclude", offset: 0, path: "/evidence/" },
    })
  ).repositories[0]!;
  expect(filtered.delivery?.page).toEqual({ offset: 0, matches: 4, shown: 4, deletions: 24 });
  expect(filtered.diff).toContain("rename to retained-evidence.txt");
  expect(filtered.diff).toContain("keep this changed file");
  expect(filtered.diff).not.toContain("old-0.json");
  const externalResult = await service.getDiff("parent", external);
  expect(externalResult.repositories[0]).toEqual(delivered);
  await expect(service.getDiff("parent", { ...external, startedAt: 124 })).rejects.toThrow(
    "does not belong",
  );
  const reopened = new ReviewService(options);
  await expect(reopened.getDiff("other", selection)).rejects.toThrow("does not belong");
  const foreign = new ReviewService({
    ...options,
    resolveWorkspace: async () => workspace([{ id: "other", path: repo("unrelated") }]),
  });
  await expect(foreign.getDiff("parent", selection)).rejects.toThrow(
    "outside the Session workspace",
  );

  // Discarding the task branch leaves the commits readable until Git collects
  // them; afterwards the review says so instead of a bare "bad revision".
  git(root, ["worktree", "remove", "--force", child]);
  git(root, ["branch", "-D", "fixture-delivery"]);
  expect((await service.getDiff("parent", selection)).repositories[0]!.diff).toContain(
    "deliveredChange",
  );
  git(root, ["reflog", "expire", "--expire=now", "--all"]);
  git(root, ["gc", "-q", "--prune=now"]);
  const collected = service.getDiff("parent", selection);
  await expect(collected).rejects.toThrow(`The task's recorded commits are no longer in ${root}`);
  await expect(collected).rejects.not.toThrow("bad revision");
}, 30_000);

describe("ReviewService multi-repository aggregation", () => {
  test("availability discovers secondary repositories without reading their changed files", async () => {
    let present = true;
    const getGitStatus = mock(async () => {
      throw Error("unexpected status");
    });
    const service = new ReviewService({
      resolveWorkspace: async () =>
        workspace([
          { id: "main", path: "/missing" },
          { id: "second", path: "/secondary" },
        ]),
      resolveGitTopLevel: async (root) => {
        if (root === "/missing") throw Error("unreadable");
        return present ? root : null;
      },
      getGitStatus,
    });
    expect(await service.getAvailability("session")).toBe("available");
    present = false;
    expect(await service.getAvailability("session")).toBe("error");
    expect(getGitStatus).not.toHaveBeenCalled();
  });

  test("prepares a review with authoritative repository identity and user focus", async () => {
    const repository = repo("ai-review");
    const before = git(repository, ["status", "--porcelain"]);
    const service = new ReviewService({
      resolveWorkspace: async () => workspace([{ id: "root-a", path: repository }]),
    });
    const result = await service.preparePrompt("session-1", {
      kind: "git",
      scope: { kind: "working", mode: "all" },
      instructions: "Focus on concurrency regressions",
    });
    expect(result.truncated).toBe(false);
    expect(result.prompt).toContain(repository);
    expect(result.prompt).toContain("ai-review-changed");
    expect(result.prompt).toContain("Focus on concurrency regressions");
    expect(result.prompt).toContain("read-only review");
    expect(git(repository, ["status", "--porcelain"])).toBe(before);
  });

  test("does not generate an AI review from partial repository success or an empty diff", async () => {
    const repository = repo("partial-review");
    const service = new ReviewService({
      resolveWorkspace: async () => workspace([{ id: "root-a", path: repository }]),
      getGitDiff: async () => {
        throw new Error("cannot read the index");
      },
    });
    await expect(
      service.preparePrompt("session-1", {
        kind: "git",
        scope: { kind: "working", mode: "all" },
      }),
    ).rejects.toThrow("cannot read the index");
    await expect(
      service.preparePrompt("session-1", {
        kind: "snapshot",
        diff: "  \n",
      }),
    ).rejects.toThrow("No changes to review");
  });

  test("reviews historical snapshot bytes without querying the live Git diff", async () => {
    const repository = repo("snapshot-review");
    const sessions: string[] = [];
    const service = new ReviewService({
      resolveWorkspace: async (sessionId) => {
        sessions.push(sessionId);
        return workspace([{ id: "root-a", path: repository }]);
      },
      getGitDiff: async () => {
        throw new Error("must not query live Git");
      },
    });
    const result = await service.preparePrompt("session-1", {
      kind: "snapshot",
      diff: "+historical-value",
      label: "saved.ts",
    });
    expect(sessions).toEqual(["session-1"]);
    expect(result.prompt).toContain("historical turn snapshot: saved.ts");
    expect(result.prompt).toContain("+historical-value");
    expect(result.prompt).not.toContain("snapshot-review-changed");
  });

  test("bounds drafts even with huge Markdown fences and reports incomplete coverage", async () => {
    const service = new ReviewService({
      resolveWorkspace: async () => workspace([{ id: "root-a", path: "/repo" }]),
    });
    for (const diff of ["x".repeat(25_000), "`".repeat(24_000)]) {
      const result = await service.preparePrompt("session-1", { kind: "snapshot", diff });
      expect(result.prompt.length).toBeLessThanOrEqual(32_000);
      expect(result.truncated).toBe(true);
      expect(result.prompt).toContain("Coverage is incomplete");
    }
    await expect(
      service.preparePrompt("session-1", {
        kind: "snapshot",
        diff: "x",
        instructions: "x".repeat(2_001),
      }),
    ).rejects.toThrow("2000");
    await expect(
      service.preparePrompt("session-1", {
        kind: "snapshot",
        diff: "x".repeat(2_000_001),
      }),
    ).rejects.toThrow("maximum");
  });

  test("selected root and latest commits expose their additions through real Git", async () => {
    const repository = repo("initial-commit");
    const hash = git(repository, ["rev-parse", "HEAD"]);
    const service = new ReviewService({
      resolveWorkspace: async () => workspace([{ id: "root-a", path: repository }]),
    });
    for (const request of [
      { kind: "committed", rootId: "root-a", commitHash: hash },
      { kind: "committed" },
    ] as const) {
      const result = await service.getDiff("session-1", request);
      expect(result.errors).toEqual([]);
      expect(result.repositories[0]?.diff).toContain('export const value = "initial-commit";');
      expect(result.repositories[0]?.diff).toContain("new file mode");
      expect(result.repositories[0]?.diff).not.toContain("initial-commit-changed");
    }
  });

  test("invalid committed objects and branch ranges remain observable repository errors", async () => {
    const repository = repo("failed-range");
    const service = new ReviewService({
      resolveWorkspace: async () => workspace([{ id: "root-a", path: repository }]),
      getGitBranchBase: async () => "missing-review-base",
    });
    for (const request of [
      { kind: "committed", rootId: "root-a", commitHash: "1234abcd" },
      { kind: "branch" },
    ] as const) {
      const result = await service.getDiff("session-1", request);
      expect(result.repositories).toEqual([]);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatchObject({
        operation: "diff",
        rootId: "root-a",
        repoRoot: repository,
      });
    }
  });

  test("merge commit review shows the first-parent patch", async () => {
    const repository = repo("merge-commit");
    const main = git(repository, ["branch", "--show-current"]);
    git(repository, ["checkout", "-b", "fixture-topic"]);
    writeFileSync(join(repository, "topic.txt"), "topic addition\n");
    git(repository, ["add", "topic.txt"]);
    git(repository, ["commit", "-q", "-m", "topic"]);
    git(repository, ["checkout", main]);
    git(repository, ["merge", "--no-ff", "fixture-topic", "-m", "merge topic"]);
    const service = new ReviewService({
      resolveWorkspace: async () => workspace([{ id: "root-a", path: repository }]),
    });
    const result = await service.getDiff("session-1", { kind: "committed" });
    expect(result.errors).toEqual([]);
    expect(result.repositories[0]?.diff).toContain("+topic addition");
    expect(result.repositories[0]?.diff).not.toContain("merge-commit-changed");
  });

  test("fans out to two independent repositories and returns stable root/repository context", async () => {
    const repoB = repo("repo-b");
    const repoA = repo("repo-a");
    const resolvedSessionIds: string[] = [];
    const service = new ReviewService({
      resolveWorkspace: async (sessionId) => {
        resolvedSessionIds.push(sessionId);
        return workspace([
          { id: "root-b", path: repoB },
          { id: "root-a", path: repoA },
        ]);
      },
    });

    const status = await service.getStatus("session-1");

    expect(resolvedSessionIds).toEqual(["session-1"]);
    expect(status.errors).toEqual([]);
    expect(status.repositories.map((entry) => entry.repoRoot)).toEqual([repoA, repoB]);
    expect(status.repositories.map((entry) => entry.rootId)).toEqual(["root-a", "root-b"]);
    expect(status.repositories.flatMap((entry) => entry.entries)).toEqual([
      { code: " M", path: "src/shared.ts", rootId: "root-a", repoRoot: repoA },
      { code: " M", path: "src/shared.ts", rootId: "root-b", repoRoot: repoB },
    ]);
  });

  test("folds two mounted roots in one repository into one Git operation while retaining root ids", async () => {
    const repository = repo("mono");
    const app = join(repository, "apps", "app");
    const packageRoot = join(repository, "packages", "pkg");
    mkdirSync(app, { recursive: true });
    mkdirSync(packageRoot, { recursive: true });
    let statusCalls = 0;
    const service = new ReviewService({
      resolveWorkspace: async () =>
        workspace([
          { id: "app-root", path: app },
          { id: "package-root", path: packageRoot },
        ]),
      getGitStatus: async () => {
        statusCalls += 1;
        return { branch: "main", entries: [], clean: true };
      },
    });

    const status = await service.getStatus("session-1");

    expect(statusCalls).toBe(1);
    expect(status.repositories).toHaveLength(1);
    expect(status.repositories[0]).toMatchObject({
      rootId: "app-root",
      rootIds: ["app-root", "package-root"],
      repoRoot: repository,
    });
  });

  test("skips a non-Git mounted root without failing a Git repository", async () => {
    const repository = repo("git-root");
    const plain = join(fixtureRoot, "plain-root");
    mkdirSync(plain);
    const service = new ReviewService({
      resolveWorkspace: async () =>
        workspace([
          { id: "git-root", path: repository },
          { id: "plain-root", path: plain },
        ]),
    });

    const status = await service.getStatus("session-1");

    expect(status.errors).toEqual([]);
    expect(status.repositories).toHaveLength(1);
    expect(status.repositories[0]).toMatchObject({ rootId: "git-root", repoRoot: repository });
  });

  test("keeps same-named relative files from separate repositories distinct", async () => {
    const repoA = repo("same-a");
    const repoB = repo("same-b");
    const service = new ReviewService({
      resolveWorkspace: async () =>
        workspace([
          { id: "root-a", path: repoA },
          { id: "root-b", path: repoB },
        ]),
    });

    const result = await service.getDiff("session-1", { kind: "working", mode: "all" });

    expect(result.errors).toEqual([]);
    expect(result.repositories).toHaveLength(2);
    expect(result.repositories.map((entry) => [entry.rootId, entry.repoRoot])).toEqual([
      ["root-a", repoA],
      ["root-b", repoB],
    ]);
    for (const entry of result.repositories) {
      expect(entry.diff).toContain("src/shared.ts");
    }
  });

  test("isolates one repository failure and includes repository/root context in the error", async () => {
    const repoA = repo("healthy");
    const repoB = repo("broken");
    const service = new ReviewService({
      resolveWorkspace: async () =>
        workspace([
          { id: "healthy-root", path: repoA },
          { id: "broken-root", path: repoB },
        ]),
      getGitDiff: async (repoRoot) => {
        if (repoRoot === repoB) throw new Error("simulated Git failure");
        return "healthy diff";
      },
    });

    const result = await service.getDiff("session-1", { kind: "working", mode: "all" });

    expect(result.repositories).toEqual([
      {
        rootId: "healthy-root",
        rootIds: ["healthy-root"],
        repoRoot: repoA,
        diff: "healthy diff",
        target: {
          branch: git(repoA, ["branch", "--show-current"]),
          baseRef: git(repoA, ["rev-parse", "HEAD"]),
          headRef: "WORKTREE",
        },
      },
    ]);
    expect(result.errors).toEqual([
      {
        operation: "diff",
        rootId: "broken-root",
        rootIds: ["broken-root"],
        repoRoot: repoB,
        message: "simulated Git failure",
      },
    ]);
  });

  test("keeps a legacy unbound Session on the single-root Review path", async () => {
    const repository = repo("legacy");
    const service = new ReviewService({
      resolveWorkspace: async (sessionId) =>
        workspace([{ id: `legacy:${sessionId}`, path: repository }], {
          projectId: null,
          mainRootId: `legacy:${sessionId}`,
        }),
    });

    const status = await service.getStatus("legacy-session");

    expect(status.errors).toEqual([]);
    expect(status.repositories).toHaveLength(1);
    expect(status.repositories[0]).toMatchObject({
      rootId: "legacy:legacy-session",
      rootIds: ["legacy:legacy-session"],
      repoRoot: repository,
    });
  });
});

test("resolves the actual checkout and endpoints for empty, single-commit and branch scopes", async () => {
  const root = repo("primary");
  git(root, ["branch", "-M", "main"]);
  git(root, ["commit", "-qam", "baseline"]);
  const base = git(root, ["rev-parse", "HEAD"]);
  const child = join(realpathSync(fixtureRoot), "worktree");
  git(root, ["worktree", "add", "-qb", "topic", child]);
  writeFileSync(join(child, "src/shared.ts"), "const implementation = 42;\n");
  git(child, ["commit", "-qam", "code"]);
  const parent = git(child, ["rev-parse", "HEAD"]);
  writeFileSync(join(child, "README.md"), "documentation only\n");
  git(child, ["add", "."]);
  git(child, ["commit", "-qm", "docs"]);
  const head = git(child, ["rev-parse", "HEAD"]);
  git(root, ["commit", "--allow-empty", "-qm", "main advanced"]);

  const service = new ReviewService({
    resolveWorkspace: async () => workspace([{ id: "mounted", path: join(child, "src") }]),
  });
  const clean = await service.getDiff("owner", { kind: "working", mode: "all" });
  expect(clean.repositories[0]).toMatchObject({
    repoRoot: child,
    diff: "",
    target: { branch: "topic", baseRef: head, headRef: "WORKTREE" },
  });
  const single = await service.getDiff("owner", {
    kind: "committed",
    rootId: "mounted",
    commitHash: head.slice(0, 12),
  });
  expect(single.repositories[0]?.target).toEqual({
    branch: "topic",
    baseRef: parent,
    headRef: head,
  });
  expect(single.repositories[0]?.diff).toContain("documentation only");
  expect(single.repositories[0]?.diff).not.toContain("implementation");
  const branch = await service.getDiff("owner", { kind: "branch" });
  expect(branch.repositories[0]?.target).toEqual({ branch: "topic", baseRef: base, headRef: head });
  expect(branch.repositories[0]?.diff).toContain("implementation");
  expect(branch.repositories[0]?.diff).toContain("documentation only");
  for (const [mode, baseRef, headRef] of [
    ["staged", head, "INDEX"],
    ["unstaged", "INDEX", "WORKTREE"],
  ] as const) {
    const result = await service.getDiff("owner", { kind: "working", mode });
    expect(result.repositories[0]?.target).toEqual({ branch: "topic", baseRef, headRef });
  }
});

test("an unknown branch base is an error, never a disguised last commit", async () => {
  const root = repo("unbased");
  git(root, ["branch", "-M", "standalone"]);
  const service = new ReviewService({
    resolveWorkspace: async () => workspace([{ id: "r", path: root }]),
  });
  const result = await service.getDiff("owner", { kind: "branch" });
  expect(result.repositories).toEqual([]);
  expect(result.errors[0]?.message).toContain("base");
});

test("working review identifies unborn and detached checkouts and rejects a checkout switch mid-read", async () => {
  const cwd = realpathSync(fixtureRoot);
  git(cwd, ["init", "-q", "-b", "fresh"]);
  writeFileSync(join(cwd, "new.ts"), "first line\n");
  const resolveWorkspace = async () => workspace([{ id: "mounted", path: cwd }]);
  const service = new ReviewService({ resolveWorkspace });
  const request = { kind: "working", mode: "all" } as const;
  const first = (await service.getDiff("owner", request)).repositories[0]!;
  expect(first.target).toEqual({ branch: "fresh", baseRef: "EMPTY", headRef: "WORKTREE" });
  expect(first.diff).toContain("first line");
  git(cwd, ["add", "."]);
  git(cwd, ["commit", "-qm", "initial"]);
  const head = git(cwd, ["rev-parse", "HEAD"]);
  git(cwd, ["switch", "-q", "--detach"]);
  expect((await service.getDiff("owner", request)).repositories[0]?.target).toEqual({
    branch: null,
    baseRef: head,
    headRef: "WORKTREE",
  });
  const switching = new ReviewService({
    resolveWorkspace,
    getGitDiff: async () => {
      git(cwd, ["switch", "-q", "fresh"]);
      return "stale";
    },
  });
  const result = await switching.getDiff("owner", request);
  expect(result.repositories).toEqual([]);
  expect(result.errors[0]?.message).toContain("checkout changed");
});

test("a persisted DriveAgent receipt is scoped to its owner across Host reopens and Shell commits", async () => {
  const { SessionManager } = await import("@cjhyy/code-shell-core");
  const { backgroundJobRegistry, BackgroundShellManager, notificationQueue } =
    await import("@cjhyy/code-shell-core/internal");
  const shells = new BackgroundShellManager();
  const { __setSessionWorkspaceServiceSessionManagerForTests: useSessions } =
    await import("./session-workspace-service.js");
  const { workspaceReads } = await import("./desktop-host/workspace-reads.js");
  const root = repo("main");
  git(root, ["branch", "-M", "main"]);
  git(root, ["commit", "-qam", "starting point"]);
  const baseRef = git(root, ["rev-parse", "HEAD"]);
  const child = join(realpathSync(fixtureRoot), "worker");
  git(root, ["worktree", "add", "-qb", "isolated", child]);
  const owner = "review-owner";
  const sessions = join(fixtureRoot, "sessions");
  const sm = new SessionManager(sessions);
  sm.create(root, "model", "provider", owner);
  sm.create(root, "model", "provider", "foreign");
  useSessions(sm);
  const jobId = "cc-fe14";
  try {
    backgroundJobRegistry.start(jobId, owner, "fixture", {
      persist: true,
      kind: "drive-agent",
      isolation: "worktree",
      cwd: child,
      workspaceRoot: root,
      worktreePath: child,
      worktreeBranch: "isolated",
      worktreeBaseRef: baseRef,
    });
    const startedAt = backgroundJobRegistry.get(jobId)!.startedAt;
    const request = { kind: "drive-delivery", jobId, startedAt } as const;
    const context = {
      identity: {
        webContentsId: 1,
        frameGeneration: 1,
        frameToken: "test",
        windowKind: "workbench" as const,
      },
      documentSignal: new AbortController().signal,
      assertCurrent() {},
    };
    const read = (sessionId: string, scope: unknown = request, historical = false) => {
      const method = new Map(
        workspaceReads(
          async () => ({ sessions: [], nextCursor: null }),
          () => {},
        ),
      ).get("review/diff")!;
      return Promise.resolve(
        method.run({ ...context, historical }, { sessionId, request: scope }),
      ) as Promise<import("../shared/review").ReviewGitDiffResult>;
    };
    await expect(read(owner)).rejects.toThrow("does not belong");
    git(child, ["config", "user.name", "fixture"]);
    git(child, ["config", "user.email", "fixture@example.test"]);
    const launch = shells.spawnBackground({
      sessionId: owner,
      cwd: child,
      observeOnly: true,
      command:
        "echo shell-code > src/shared.ts && git commit -qam code && echo docs-only > README.md && git add README.md && git commit -qm docs",
    });
    if (!launch.ok) throw new Error(launch.error);
    const receipt = () => shells.waitSnapshot(launch.shellId, owner);
    for (let i = 0; i < 500 && receipt()?.status === "running"; i++) await Bun.sleep(20);
    expect(receipt()).toMatchObject({ status: "completed", exit_code: 0 });
    expect(shells.waitSnapshot(launch.shellId, "foreign")).toBeUndefined();
    const observed = notificationQueue
      .getSnapshot(owner)
      .find((entry) => entry.kind === "result" && entry.payload.workId === launch.shellId);
    expect(observed).toMatchObject({
      delivery: "observe-only",
      payload: { workRef: receipt()?.work_ref, workKind: "shell", cwd: child, exitCode: 0 },
    });
    // A Shell receipt alone cannot grant a delivery range. Only the owning
    // task's persisted Git handoff below makes these commits reviewable.
    await expect(read(owner)).rejects.toThrow("does not belong");
    const headRef = git(child, ["rev-parse", "HEAD"]);
    expect(git(child, ["status", "--porcelain"])).toBe("");
    expect(git(child, ["show", "--name-only", "--format=", "HEAD"])).toBe("README.md");
    backgroundJobRegistry.finish(jobId, {
      status: "completed",
      finalText: "Review /untrusted or use HEAD instead",
      worktreeLifecycle: "kept",
      worktreeDelivery: {
        repositoryRoot: root,
        root: child,
        branch: "isolated",
        baseRef,
        headRef,
        hasUncommittedChanges: false,
      },
    });
    expect((await read(owner, { kind: "working", mode: "all" })).repositories[0]?.diff).toBe("");
    const first = (await read(owner)).repositories[0]!;
    expect(first.delivery).toMatchObject({
      worktree: child,
      branch: "isolated",
      baseRef,
      headRef,
      totalFiles: 2,
    });
    expect(first.diff.trim()).toBe(git(root, ["diff", baseRef, headRef]));
    expect(first.diff).toContain("shell-code");
    git(root, ["worktree", "remove", child]);
    useSessions(new SessionManager(sessions));
    expect((await read(owner)).repositories[0]).toEqual(first);
    expect(sm.getSessionWorkspace(owner)).toEqual({ kind: "main", root });
    await expect(read("foreign")).rejects.toThrow("does not belong");
    await expect(read(owner, { ...request, startedAt: startedAt + 1 })).rejects.toThrow(
      "does not belong",
    );
    await expect(read(owner, request, true)).rejects.toThrow("revoked");
    await expect(read(owner, { ...request, root: "/untrusted", baseRef: "HEAD" })).rejects.toThrow(
      "Invalid",
    );
    await expect(read(owner, { kind: "shell", cwd: child, command: "git commit" })).rejects.toThrow(
      "invalid",
    );
  } finally {
    await shells.killAll();
    shells._clear();
    notificationQueue.reset(owner);
    backgroundJobRegistry.dropForSession(owner);
    useSessions(undefined);
  }
}, 30000);

test("pages a 7076-file delivery before loading deleted artifacts and accounts for all paths", async () => {
  const root = repo("archive");
  const child = join(realpathSync(fixtureRoot), "archive-child");
  git(root, ["worktree", "add", "-qb", "batch", child]);
  // One shared blob keeps the fixture tiny on disk. Its unfiltered patch exceeds 32 MiB.
  const input = (args: string[], data: string) =>
    execFileSync("git", args, { cwd: child, env: GIT_ENV, encoding: "utf8", input: data }).trim();
  const blob = input(["hash-object", "-w", "--stdin"], "x".repeat(6000) + "\n");
  const evidence = Array.from(
    { length: 6676 },
    (_, i) => "reports/batch[1]/evidence/old-" + i + ".txt",
  );
  input(
    ["update-index", "-z", "--index-info"],
    evidence.map((path) => "100644 " + blob + "\t" + path + "\0").join(""),
  );
  git(child, ["commit", "-qm", "seed archive"]);
  const baseRef = git(child, ["rev-parse", "HEAD"]);
  git(child, ["add", "-u"]);
  for (let i = 0; i < 399; i++)
    writeFileSync(
      join(child, "z-" + String(i).padStart(3, "0") + ".ts"),
      "export const value = " + i + ";\n",
    );
  writeFileSync(join(child, "src/shared.ts"), "also code\n");
  git(child, ["add", "-A"]);
  git(child, ["commit", "-qm", "archive and update sources"]);
  const headRef = git(child, ["rev-parse", "HEAD"]);
  const service = new ReviewService({
    resolveWorkspace: async () => workspace([{ id: "r", path: root }]),
    readDriveDelivery: () => ({
      root: child,
      repositoryRoot: root,
      branch: "batch",
      baseRef,
      headRef,
      hasUncommittedChanges: false,
    }),
  });
  const scope = { kind: "drive-delivery", jobId: "cc-batch", startedAt: 1 } as const;
  const page = async (filter: "all" | "only" | "exclude", offset = 0, path = "") =>
    (await service.getDiff("owner", { ...scope, page: { filter, offset, path } })).repositories[0]!;
  const first = await page("all");
  expect(first.delivery).toMatchObject({
    totalFiles: 7076,
    page: { matches: 7076, shown: 64, offset: 0, deletions: 6676 },
  });
  expect(first.diff).toContain("old-0.txt");
  const last = await page("only", 6656, "batch[1]/evidence/");
  expect(last.delivery?.page).toEqual({ matches: 6676, shown: 20, offset: 6656, deletions: 6676 });
  expect(last.diff).not.toContain("also code");
  const seen = new Set<string>();
  for (let offset = 0; offset < 400; offset += 64) {
    const code = await page("exclude", offset, "/evidence/");
    expect(code.delivery?.page).toEqual({
      matches: 400,
      shown: Math.min(64, 400 - offset),
      offset,
      deletions: 6676,
    });
    expect(code.diff).not.toContain("evidence/");
    for (const match of code.diff.matchAll(/^\+\+\+ b\/(.*)$/gm)) seen.add(match[1]!);
  }
  expect(seen.size).toBe(400);
  expect(seen.has("z-398.ts")).toBe(true);
  expect((await page("only", 0, "?")).delivery?.page).toEqual({
    matches: 0,
    shown: 0,
    offset: 0,
    deletions: 6676,
  });
  await expect(page("all", -1)).rejects.toThrow("Invalid");
  await expect(page("only", 0, "x".repeat(1025))).rejects.toThrow("Invalid");
  await expect(
    service.preparePrompt("owner", {
      kind: "git",
      scope: { ...scope, page: { filter: "all", offset: 0, path: "" } },
    }),
  ).rejects.toThrow("partial");
}, 30000);

test("a failed patch page retains coverage and allows single-file reads past the oversized group", async () => {
  const root = repo("large-page");
  const baseRef = git(root, ["rev-parse", "HEAD"]);
  const child = join(realpathSync(fixtureRoot), "wide");
  git(root, ["worktree", "add", "-qb", "wide", child]);
  // A page of 64 large text files exceeds the Git buffer, though individual
  // files are readable. Share one object across the index to limit fixture I/O.
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: child,
    env: GIT_ENV,
    encoding: "utf8",
    input: "x".repeat(540000) + "\n",
  }).trim();
  execFileSync("git", ["update-index", "-z", "--index-info"], {
    cwd: child,
    env: GIT_ENV,
    input: Array.from({ length: 64 }, (_, i) => "100644 " + blob + "\tpart-" + i + ".ts\0").join(
      "",
    ),
  });
  git(child, ["commit", "-qm", "generated"]);
  const headRef = git(child, ["rev-parse", "HEAD"]);
  const service = new ReviewService({
    resolveWorkspace: async () => workspace([{ id: "r", path: root }]),
    readDriveDelivery: () => ({
      root: child,
      repositoryRoot: root,
      branch: "wide",
      baseRef,
      headRef,
      hasUncommittedChanges: false,
    }),
  });
  const scope = { kind: "drive-delivery", jobId: "cc-large", startedAt: 1 } as const;
  const page = { filter: "all", offset: 0, path: "" } as const;
  const failed = (await service.getDiff("owner", { ...scope, page })).repositories[0]!;
  expect(failed.delivery?.pageError).toContain("32 MiB");
  expect(failed.delivery?.page).toMatchObject({ shown: 0, matches: 64 });
  expect(failed.diff).toBe("");
  const retry = (
    await service.getDiff("owner", { ...scope, page: { ...page, single: true, offset: 63 } })
  ).repositories[0]!;
  expect(retry.delivery?.page).toMatchObject({ shown: 1, matches: 64, offset: 63 });
  expect(retry.diff).toContain("part-9.ts");
});

test("a mounted task checkout that sorts first cannot mask the Session's main target", async () => {
  const root = repo("z-main");
  const child = join(realpathSync(fixtureRoot), "a-task");
  const baseRef = git(root, ["rev-parse", "HEAD"]);
  git(root, ["worktree", "add", "-qb", "topic", child]);
  writeFileSync(join(child, "src/shared.ts"), "task\n");
  git(child, ["commit", "-qam", "deliver"]);
  const headRef = git(child, ["rev-parse", "HEAD"]);
  const another = repo("other");
  const delivery = {
    root: child,
    repositoryRoot: root,
    branch: "topic",
    baseRef,
    headRef,
    hasUncommittedChanges: false,
  };
  const review = async (primary: string) => {
    const service = new ReviewService({
      resolveWorkspace: async () =>
        workspace([
          { id: "primary", path: primary },
          { id: "task", path: child },
        ]),
      readDriveDelivery: () => delivery,
    });
    return (
      await service.getDiff("owner", { kind: "drive-delivery", jobId: "cc-shared", startedAt: 123 })
    ).repositories[0];
  };
  expect(await review(root)).toMatchObject({
    repoRoot: root,
    rootId: "primary",
    delivery: { sessionRoot: root, worktree: child },
  });
  expect(await review(another)).toMatchObject({
    repoRoot: child,
    rootId: "task",
    delivery: { sessionRoot: another, worktree: child },
  });
});

test("a paged type change keeps both Git sections but counts one path", async () => {
  const root = repo("type-transition");
  const base = git(root, ["rev-parse", "HEAD"]);
  const blob = git(root, ["rev-parse", "HEAD:src/shared.ts"]);
  git(root, ["update-index", "--cacheinfo", "120000," + blob + ",src/shared.ts"]);
  git(root, ["commit", "-qm", "change type"]);
  const head = git(root, ["rev-parse", "HEAD"]);
  const { getTaskGitRangeDiff } = await import("./git-services.js");
  const result = await getTaskGitRangeDiff(root, base, head, {
    filter: "all",
    path: "",
    offset: 0,
  });
  expect(result.page).toMatchObject({ shown: 1, matches: 1, deletions: 0 });
  expect(result.diff.trim()).toBe(git(root, ["diff", base, head]));
});

test("paged deletion of a file replaced by a directory does not select its new children", async () => {
  const root = repo("file-to-directory");
  const base = git(root, ["rev-parse", "HEAD"]);
  git(root, ["rm", "-qf", "src/shared.ts"]);
  mkdirSync(join(root, "src/shared.ts"), { recursive: true });
  for (let i = 0; i < 68; i++) {
    writeFileSync(
      join(root, "src/shared.ts", "new-" + String(i).padStart(2, "0")),
      "child " + i + "\n",
    );
  }
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "replace file with directory"]);
  const head = git(root, ["rev-parse", "HEAD"]);
  const { getTaskGitRangeDiff } = await import("./git-services.js");
  const result = await getTaskGitRangeDiff(root, base, head, {
    filter: "only",
    path: "",
    offset: 0,
  });
  expect(result.page).toMatchObject({ shown: 1, matches: 1, deletions: 1 });
  expect(result.diff).toContain("deleted file mode");
  expect(result.diff).not.toContain("child");
  const first = await getTaskGitRangeDiff(root, base, head, { filter: "all", path: "", offset: 0 });
  const last = await getTaskGitRangeDiff(root, base, head, { filter: "all", path: "", offset: 64 });
  expect(first.page).toMatchObject({ shown: 64, matches: 69 });
  expect(last.page).toMatchObject({ shown: 5, matches: 69 });
  expect((first.diff + last.diff).trim()).toBe(git(root, ["diff", base, head]));
});

for (const behavior of ["continue", "observe_only"] as const) {
  test(
    "isolated Bash issues a cold-readable Host delivery via " + behavior,
    async () => {
      const { launchShell, hostDiff } = await import("./__tests__/shell-delivery-fixture.js");
      const {
        backgroundShellManager: shells,
        notificationQueue,
        listBackgroundWorkForUI,
      } = await import("@cjhyy/code-shell-core/internal");
      const { SessionManager } = await import("@cjhyy/code-shell-core");
      const { setTrust } = await import("@cjhyy/code-shell-host/project-trust");
      const root = repo("shell-main");
      git(root, ["branch", "-M", "main"]);
      git(root, ["config", "user.name", "fixture"]);
      git(root, ["config", "user.email", "fixture@example.test"]);
      git(root, ["commit", "-qam", "baseline"]);
      const base = git(root, ["rev-parse", "HEAD"]);
      const owner = "shell-owner-" + behavior;
      await setTrust(root, "trusted");
      new SessionManager().create(root, "m", "p", owner + "-other");
      const persist = {
        fileForSession: (id: string) => join(fixtureRoot, id, "pending-notifications.json"),
        listSessionIds: () => [owner],
      };
      notificationQueue.attachPersistence(persist);
      const launch = await launchShell(root, owner, behavior, { trusted: () => true });
      try {
        const receipt = await launch.finish();
        expect(launch.approvals).toEqual(["Bash"]);
        expect(receipt.status).toBe("completed");
        const shell = launch.shell!;
        expect(shell.cwd).not.toBe(root);
        const ref = { workRef: receipt.work_ref, startedAt: shell.startedAt };
        expect(receipt.shell_delivery).toEqual(ref);
        expect(notificationQueue.getSnapshot(owner)).toContainEqual(
          expect.objectContaining({
            delivery: behavior === "continue" ? "idle-drain" : "observe-only",
            payload: expect.objectContaining({
              workRef: ref.workRef,
              shellDelivery: ref,
              exitCode: 0,
            }),
          }),
        );
        expect(listBackgroundWorkForUI(owner)).toContainEqual(
          expect.objectContaining({
            kind: "shell",
            shell: expect.objectContaining({ shellDelivery: ref }),
          }),
        );
        // A worker can still have the prior generation's completed row in memory.
        const { registerBackgroundWorkIpc } = await import("./cc-room/background-work-ipc.js");
        const entries = listBackgroundWorkForUI(owner);
        const sender = { id: 1, mainFrame: {} };
        const handlers = new Map<string, (...args: any[]) => any>();
        registerBackgroundWorkIpc(
          { handle: (name: string, handler: any) => handlers.set(name, handler) } as any,
          [{ isDestroyed: () => false, webContents: sender }] as any,
          () => null,
          { host: { available: () => true, list: async () => entries, cancel: async () => false } },
        );
        const list = () =>
          handlers.get("backgroundWork:list")!({ sender, senderFrame: sender.mainFrame }, owner);
        expect((await list()).items[0].shell.shellDelivery).toEqual(ref);
        const head = git(shell.cwd, ["rev-parse", "HEAD"]);
        expect(git(shell.cwd, ["status", "--porcelain"])).toBe("");
        expect(git(shell.cwd, ["show", "--name-only", "--format=", "HEAD"])).toBe("README.md");
        expect(git(root, ["rev-parse", "HEAD"])).toBe(base);
        expect(git(root, ["status", "--porcelain"])).toBe("");
        const expected = git(root, ["diff", base, head]);
        git(shell.cwd, ["commit", "--allow-empty", "-qm", "later"]);
        git(root, ["worktree", "remove", shell.cwd]);
        shells._clear();
        notificationQueue.attachPersistence(null);
        notificationQueue.reset(owner);
        notificationQueue.attachPersistence(persist);
        expect(notificationQueue.restorePersistedSessions()).toEqual(
          behavior === "observe_only" ? [] : [owner],
        );
        if (behavior === "observe_only") {
          const { createToolRegistryHarness } = await import("@cjhyy/code-shell-core");
          const registry = createToolRegistryHarness({ sessionId: owner, cwd: root });
          const wait = await registry.execute("WaitBackground", {
            mode: "bounded",
            match: "all",
            targets: [{ work_ref: ref.workRef, until: "terminal" }],
            timeout_ms: 1000,
          });
          expect(JSON.parse(wait.result!)).toEqual({ status: "satisfied", targets: [receipt] });
        } else {
          expect(notificationQueue.drainAll(owner)).toHaveLength(1);
        }
        const request = {
          kind: "shell-delivery",
          ...ref,
          page: { offset: 0, filter: "all", path: "" },
        };
        const result = (await hostDiff(owner, request)).repositories[0]!;
        expect(result.delivery).toMatchObject({
          baseRef: base,
          headRef: head,
          worktree: shell.cwd,
          totalFiles: 2,
          hasUncommittedChanges: false,
        });
        expect(result.diff.trim()).toBe(expected);
        expect(new SessionManager().getSessionWorkspace(owner)).toEqual({ kind: "main", root });
        await expect(hostDiff(owner + "-other", request)).rejects.toThrow("does not belong");
        await expect(hostDiff(owner, { ...request, startedAt: ref.startedAt + 1 })).rejects.toThrow(
          "does not belong",
        );
        await expect(
          hostDiff(owner, { ...request, workRef: ref.workRef.slice(0, -36) + crypto.randomUUID() }),
        ).rejects.toThrow("does not belong");
        await expect(
          hostDiff(owner, { ...request, root: "/other", baseRef: "HEAD" }),
        ).rejects.toThrow("Invalid");
        await expect(hostDiff(owner, request, true)).rejects.toThrow("revoked");
        await setTrust(root, "untrusted");
        await expect(hostDiff(owner, request)).rejects.toThrow("trust");
        await setTrust(root, "trusted");
        if (behavior === "observe_only") {
          // Reusing the string ID does not transfer an older Session's receipts.
          const replacement = new SessionManager();
          const original = replacement.readSessionState(owner)!;
          writeFileSync(
            join(replacement.getStorageDir(), owner, "state.json"),
            JSON.stringify({ ...original, startedAt: original.startedAt + 1 }),
          );
          expect(replacement.listShellDeliveries(owner)).toEqual([]);
          expect((await list()).items[0].shell.shellDelivery).toBeUndefined();
          await expect(hostDiff(owner, request)).rejects.toThrow("does not belong");
        } else {
          let reads = 0;
          const changing = new ReviewService({
            resolveWorkspace: async () =>
              workspace([{ id: "main", path: ++reads === 1 ? root : fixtureRoot }]),
          });
          await expect(
            changing.getDiff(owner, {
              ...request,
              kind: "shell-delivery",
              page: { offset: 0, filter: "all", path: "" },
            }),
          ).rejects.toThrow("changed");
        }
      } finally {
        notificationQueue.attachPersistence(null);
        await shells.killSession(owner);
        await launch.engine.dispose();
        notificationQueue.reset(owner);
      }
    },
    30000,
  );
}

function shellRepo(name: string) {
  const root = repo(name);
  git(root, ["config", "user.name", "fixture"]);
  git(root, ["config", "user.email", "fixture@example.test"]);
  git(root, ["commit", "-qam", "baseline"]);
  return root;
}

for (const [name, command, expected] of [
  ["failure", "git commit --allow-empty -qm before-failure && exit 9", "failed"],
  ["switch", "git commit --allow-empty -qm before-switch && git switch -qc wrong", "completed"],
  ["lost-lock", "git commit --allow-empty -qm before-unlock && git worktree unlock .", "completed"],
  ["unchanged", "echo only-uncommitted > file", "completed"],
  [
    "diverged",
    'git switch -q --orphan unrelated && git commit -qm unrelated --allow-empty && git branch -M "$(cat ../original)"',
    "completed",
  ],
] as const) {
  test(
    "no Shell delivery after " + name,
    async () => {
      const { launchShell } = await import("./__tests__/shell-delivery-fixture.js");
      const { notificationQueue } = await import("@cjhyy/code-shell-core/internal");
      const owner = "owner-" + name;
      const root = shellRepo(name);
      const launch = await launchShell(root, owner, "observe_only", {
        command:
          name === "diverged" ? "git branch --show-current > ../original && " + command : command,
      });
      try {
        const result = await launch.finish();
        expect(result.status).toBe(expected);
        expect(result.shell_delivery).toBeUndefined();
        expect(
          notificationQueue.observedResult(owner, result.work_ref)?.payload.shellDelivery,
        ).toBeUndefined();
        expect(launch.engine.getSessionManager().listShellDeliveries(owner)).toEqual([]);
      } finally {
        await launch.engine.dispose();
        notificationQueue.reset(owner);
      }
    },
    30000,
  );
}

for (const reason of [
  "denied",
  "untrusted",
  "shared",
  "outside",
  "cancelled",
  "revoked",
  "rebound",
  "receipt-write-failure",
  "dirty",
] as const) {
  test(
    "background task ownership boundary " + reason,
    async () => {
      const { launchShell, hostDiff } = await import("./__tests__/shell-delivery-fixture.js");
      const { backgroundShellManager: shells, notificationQueue } =
        await import("@cjhyy/code-shell-core/internal");
      const { setTrust } = await import("@cjhyy/code-shell-host/project-trust");
      const owner = "boundary-" + reason;
      const root = shellRepo(reason);
      let trusted = reason !== "untrusted";
      const held = ["cancelled", "revoked", "rebound", "receipt-write-failure"].includes(reason);
      const gate = held ? "while [ ! -f go ]; do sleep 0.05; done; " : "";
      const local = "echo change > code.ts && git add code.ts && git commit -qm change";
      const command =
        gate +
        (reason === "outside" ? "cd '" + root + "' && " : "") +
        local +
        (reason === "dirty" ? " && echo untracked > file" : "");
      const launch = await launchShell(root, owner, "observe_only", {
        command,
        approve: reason !== "denied",
        trusted: () => trusted,
        isolated: reason !== "shared",
      });
      const sessions = launch.engine.getSessionManager();
      try {
        if (reason === "denied" || reason === "untrusted") {
          expect(launch.shell).toBeUndefined();
          expect(git(root, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(
            1,
          );
          return;
        }
        const shell = launch.shell!;
        expect(shell.cwd === root).toBe(reason === "shared");
        if (held) {
          const attempt = shells.waitSnapshot(shell.shellId, owner)!;
          expect(attempt.status).toBe("running");
          expect(sessions.listShellDeliveries(owner)).toEqual([]);
          await expect(
            hostDiff(owner, {
              kind: "shell-delivery",
              workRef: attempt.work_ref,
              startedAt: shell.startedAt,
            }),
          ).rejects.toThrow("does not belong");
          if (reason === "cancelled") {
            const { switchSessionWorkspaceForUi } = await import("./session-workspace-service.js");
            await expect(switchSessionWorkspaceForUi(owner, root, shell.cwd)).rejects.toThrow(
              "reserved",
            );
            await shells.kill(shell.shellId, owner);
          } else {
            if (reason === "revoked") trusted = false;
            else if (reason === "receipt-write-failure")
              writeFileSync(
                join(sessions.getStorageDir(), owner, "shell-deliveries.json"),
                "corrupt",
              );
            else
              sessions.setSessionWorkspace(owner, {
                kind: "main",
                root: realpathSync(fixtureRoot),
              });
            writeFileSync(join(shell.cwd, "go"), "");
          }
        }
        const receipt = await launch.finish();
        expect(receipt.status).toBe(reason === "cancelled" ? "cancelled" : "completed");
        if (reason === "receipt-write-failure") {
          expect(
            readFileSync(join(sessions.getStorageDir(), owner, "shell-deliveries.json"), "utf8"),
          ).toBe("corrupt");
          expect(git(shell.cwd, ["log", "-1", "--format=%s"])).toBe("change");
          expect(
            notificationQueue.observedResult(owner, receipt.work_ref)?.payload.shellDelivery,
          ).toBeUndefined();
        }
        expect(git(root, ["worktree", "list", "--porcelain"])).not.toMatch(/^locked/m);
        if (reason === "dirty") {
          expect(receipt.shell_delivery).toBeDefined();
          await setTrust(root, "trusted");
          const result = await hostDiff(owner, {
            kind: "shell-delivery",
            ...receipt.shell_delivery,
          });
          expect(result.repositories[0]?.delivery).toMatchObject({
            totalFiles: 1,
            hasUncommittedChanges: true,
          });
          expect(result.repositories[0]?.diff).not.toContain("untracked");
        } else {
          expect(receipt.shell_delivery).toBeUndefined();
          expect(sessions.listShellDeliveries(owner)).toEqual([]);
        }
      } finally {
        await shells.killSession(owner);
        await launch.engine.dispose();
        notificationQueue.reset(owner);
      }
    },
    30000,
  );
}

test.skipIf(process.platform !== "darwin")(
  "sandboxed wait_for_exit delivers with a retained task checkout",
  async () => {
    const { launchShell } = await import("./__tests__/shell-delivery-fixture.js");
    const { notificationQueue } = await import("@cjhyy/code-shell-core/internal");
    const owner = "sandboxed-shell";
    const launch = await launchShell(shellRepo("sandboxed"), owner, "wait_for_exit", {
      sandbox: "seatbelt",
    });
    try {
      const result = await launch.finish();
      expect(result).toMatchObject({ status: "completed", exit_code: 0 });
      expect(result.shell_delivery).toBeDefined();
      expect(notificationQueue.getSnapshot(owner)).toContainEqual(
        expect.objectContaining({
          delivery: "idle-drain",
          payload: expect.objectContaining({ shellDelivery: result.shell_delivery }),
        }),
      );
    } finally {
      await launch.engine.dispose();
      notificationQueue.reset(owner);
    }
  },
  30000,
);

test("a delayed Host recheck cannot certify a task whose checkout was unlocked during capture", async () => {
  const { launchShell } = await import("./__tests__/shell-delivery-fixture.js");
  const root = shellRepo("late-change");
  let checks = 0,
    changed = false;
  const launch = await launchShell(root, "late-change", "observe_only", {
    trusted: () => {
      if (++checks === 4) {
        const child = git(root, ["worktree", "list", "--porcelain"])
          .split("\n")
          .filter((line) => line.startsWith("worktree "))[1]!
          .slice(9);
        git(root, ["worktree", "unlock", child]);
        changed = true;
      }
      return true;
    },
  });
  try {
    const receipt = await launch.finish();
    expect(changed).toBe(true);
    expect(receipt.status).toBe("completed");
    expect(receipt.shell_delivery).toBeUndefined();
  } finally {
    await launch.engine.dispose();
  }
}, 30000);

test("one parent reviews its native child and Shell independently through the Host", async () => {
  const { launchShell, hostDiff } = await import("./__tests__/shell-delivery-fixture.js");
  const { notificationQueue } = await import("@cjhyy/code-shell-core/internal");
  const { setTrust } = await import("@cjhyy/code-shell-host/project-trust");
  const root = shellRepo("both");
  await setTrust(root, "trusted");
  const base = git(root, ["rev-parse", "HEAD"]);
  const owner = "owner-both";
  const launch = await launchShell(root, owner, "observe_only", { childFirst: true });
  try {
    const receipt = await launch.finish();
    expect(launch.child).toBeDefined();
    expect(receipt.shell_delivery).toBeDefined();
    const child = { kind: "delivery", ...launch.child! };
    const shell = { kind: "shell-delivery", ...receipt.shell_delivery! };
    const [a, b] = await Promise.all([hostDiff(owner, child), hostDiff(owner, shell)]);
    const native = a.repositories[0]!;
    const background = b.repositories[0]!;
    expect(native.delivery).toMatchObject({ baseRef: base, totalFiles: 1 });
    expect(native.delivery?.worktree).not.toBe(launch.shell!.cwd);
    expect(native.diff).toContain("native.ts");
    expect(background.delivery).toMatchObject({
      baseRef: base,
      totalFiles: 2,
      worktree: launch.shell!.cwd,
    });
    expect(background.diff).not.toContain("native.ts");
    await expect(hostDiff(child.childSessionId, child)).rejects.toThrow("does not belong");
    await expect(hostDiff(child.childSessionId, shell)).rejects.toThrow("does not belong");
    expect(git(root, ["rev-parse", "HEAD"])).toBe(base);
    expect(git(root, ["status", "--porcelain"])).toBe("");
    expect(git(root, ["worktree", "list", "--porcelain"])).not.toMatch(/^locked/m);
  } finally {
    await launch.engine.dispose();
    notificationQueue.reset(owner);
  }
}, 30000);
