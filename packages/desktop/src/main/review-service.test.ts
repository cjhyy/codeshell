import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
        } as Electron.Session)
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
