import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { createShellWorkspace } from "./background-shell.js";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import * as gitExec from "./git-exec.js";
import { listWorktreesFast } from "./query.js";
import { subAgentWorktree } from "./subagent.js";
import {
  copyWorktreeIncludes,
  createWorktree,
  inspectWorktreeChanges,
  lockWorktree,
  removeWorktree,
  unlockWorktree,
} from "./crud.js";

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8" }).trim();
}

describe("coding worktree CRUD", () => {
  let repo: string;
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cs-wt-crud-root-"));
    repo = join(root, "repo");
    mkdirSync(repo);
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "t@t.t"]);
    git(repo, ["config", "user.name", "t"]);
    writeFileSync(join(repo, "f.txt"), "x\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "init"]);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  for (const mode of ["cancel", "failure"] as const) {
    test.skipIf(process.platform === "win32")(
      "retains the checkout but releases the reservation after post-checkout " + mode,
      async () => {
        const marker = join(root, "hook-started");
        writeFileSync(
          join(repo, ".git", "hooks", "post-checkout"),
          `#!/bin/sh
echo kept > retained
pwd -P > ../../hook-checkout
echo started > ../../hook-started
${mode === "cancel" ? "sleep 0.4" : "exit 1"}
`,
          { mode: 0o755 },
        );
        const controller = new AbortController();
        const task = createShellWorkspace(
          repo,
          { sessionId: "owner", shellId: "bg_1", workRef: "fixture", startedAt: 1 },
          controller.signal,
        );
        const result = task.then(
          () => "unexpected launch",
          () => "stopped",
        );
        if (mode === "cancel") {
          for (let i = 0; i < 500 && !existsSync(marker); i++) await Bun.sleep(10);
          controller.abort();
        }
        expect(await result).toBe("stopped");
        expect(existsSync(marker)).toBe(true);
        // The fixture itself may already live below a .worktrees directory.
        // Match the exact checkout that ran this hook, even after cancellation.
        const checkout = readFileSync(join(root, "hook-checkout"), "utf8").trimEnd();
        expect(dirname(checkout)).toBe(join(realpathSync(root), ".worktrees"));
        const list = git(repo, ["worktree", "list", "--porcelain", "-z"]);
        expect(list.split("\0")).toContain(`worktree ${checkout}`);
        expect(readFileSync(join(checkout, "retained"), "utf8")).toBe("kept\n");
        expect(list).not.toContain("locked codeshell-shell-");
      },
    );
  }

  test("concurrent Shell checkouts release only their own lock and release is idempotent", async () => {
    const [first, second] = await Promise.all(
      ["one", "two"].map((workRef) =>
        createShellWorkspace(
          repo,
          { sessionId: "owner", shellId: "bg_1", workRef, startedAt: 1 },
          new AbortController().signal,
        ),
      ),
    );
    expect(first!.root).not.toBe(second!.root);
    const locks = () => git(repo, ["worktree", "list", "--porcelain"]).match(/^locked .*/gm);
    expect(locks()).toHaveLength(2);
    await Promise.all([first!.release(), first!.release()]);
    expect(locks()).toHaveLength(1);
    git(repo, ["worktree", "unlock", second!.root]);
    git(repo, ["worktree", "lock", "--reason", "user reserved", second!.root]);
    await second!.release();
    expect(locks()).toEqual(["locked user reserved"]);
  });

  test("a native child and Shell have independent writable ref directories", async () => {
    const parent = await createWorktree(repo, "parent", "parent01");
    const child = await subAgentWorktree.create(parent.worktreePath, "child001");
    const other = await subAgentWorktree.create(repo, "child002");
    const task = await createShellWorkspace(
      repo,
      { sessionId: "parent01", shellId: "bg_1", workRef: "coexist", startedAt: 1 },
      new AbortController().signal,
    );
    try {
      const paths = await subAgentWorktree.commitPaths(child);
      for (const branch of [
        parent.worktreeBranch,
        other.branch,
        git(task.root, ["branch", "--show-current"]),
      ]) {
        for (const section of ["refs", "logs/refs"]) {
          const ref = join(repo, ".git", section, "heads", branch);
          expect(paths.some((path) => ref.startsWith(path + sep))).toBe(false);
        }
      }
      git(child.root, ["commit", "--allow-empty", "-qm", "child"]);
      const signal = new AbortController().signal;
      await task.verifyStart(signal, async () => {});
      expect(await task.capture(signal, async () => {})).toBeUndefined();
      expect(await subAgentWorktree.captureDelivery(repo, child, signal)).toMatchObject({
        headRef: git(child.root, ["rev-parse", "HEAD"]),
        hasUncommittedChanges: false,
      });
      expect(git(parent.worktreePath, ["rev-parse", "HEAD"])).toBe(child.baseRef);
    } finally {
      await task.release();
    }
  });

  for (const change of ["branch", "head", "unused"] as const) {
    test.skipIf(process.platform === "win32")(
      "native checkout changed during the status read: " + change,
      async () => {
        const child = await subAgentWorktree.create(repo, "child001");
        if (change !== "unused") git(child.root, ["commit", "--allow-empty", "-qm", "child"]);
        git(child.root, ["branch", "other"]);
        const monitor = join(root, "monitor");
        const mutate =
          change === "head"
            ? "git update-ref HEAD " + child.baseRef
            : "git symbolic-ref HEAD refs/heads/other";
        writeFileSync(monitor, `#!/bin/sh\n${mutate}\nprintf 'token\\0/\\0'\n`, { mode: 0o755 });
        git(repo, ["config", "core.fsmonitor", monitor]);
        if (change === "unused") {
          expect(await subAgentWorktree.discardUnused(repo, child)).toBe(false);
          expect(git(child.root, ["branch", "--show-current"])).toBe("other");
          return;
        }
        const result = await subAgentWorktree.captureDelivery(
          repo,
          child,
          new AbortController().signal,
        );
        if (change === "head") expect(git(child.root, ["rev-parse", "HEAD"])).toBe(child.baseRef);
        else expect(git(child.root, ["branch", "--show-current"])).toBe("other");
        expect(result).toBeUndefined();
      },
    );
  }

  test.skipIf(process.platform === "win32")(
    "removing an unused child cannot rerun the checkout monitor after validation",
    async () => {
      const child = await subAgentWorktree.create(repo, "child001");
      git(child.root, ["branch", "other"]);
      const monitor = join(root, "monitor");
      writeFileSync(
        monitor,
        `#!/bin/sh
case "$GIT_DIR" in
  */worktrees/*)
    marker="$(dirname "$0")/checked"
    if test -f "$marker"; then
      git symbolic-ref HEAD refs/heads/other && echo changed > "$marker"
    else
      echo original > "$marker"
    fi
    ;;
esac
printf 'token\\0/\\0'
`,
        { mode: 0o755 },
      );
      git(repo, ["config", "core.fsmonitor", monitor]);
      expect(await subAgentWorktree.discardUnused(repo, child)).toBe(true);
      expect(readFileSync(join(root, "checked"), "utf8")).toBe("original\n");
      expect(existsSync(child.root)).toBe(false);
      expect(git(repo, ["rev-parse", "other"])).toBe(child.baseRef);
    },
  );

  test("native delivery tracks untracked changes even if local status hides them", async () => {
    git(repo, ["config", "status.showUntrackedFiles", "no"]);
    const child = await subAgentWorktree.create(repo, "child001");
    writeFileSync(join(child.root, "new.txt"), "draft");
    expect(
      await subAgentWorktree.captureDelivery(repo, child, new AbortController().signal),
    ).toMatchObject({ hasUncommittedChanges: true });
  });

  test("a cancelled unused child keeps ignored work", async () => {
    writeFileSync(join(repo, ".gitignore"), "local.txt\n");
    git(repo, ["add", ".gitignore"]);
    git(repo, ["commit", "-qm", "ignore local"]);
    const child = await subAgentWorktree.create(repo, "child001");
    writeFileSync(join(child.root, "local.txt"), "keep");
    expect(await subAgentWorktree.discardUnused(repo, child)).toBe(false);
    expect(readFileSync(join(child.root, "local.txt"), "utf8")).toBe("keep");
  });

  test("a cancelled unused child is removed with the dependencies a hook installed", async () => {
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    git(repo, ["add", ".gitignore"]);
    git(repo, ["commit", "-qm", "ignore dependencies"]);
    const child = await subAgentWorktree.create(repo, "child001");
    mkdirSync(join(child.root, "node_modules"));
    writeFileSync(join(child.root, "node_modules", "index.js"), "generated\n");
    expect(await subAgentWorktree.discardUnused(repo, child)).toBe(true);
    expect(existsSync(child.root)).toBe(false);
  });

  test.skipIf(process.platform === "win32")(
    "a failed native checkout keeps hook edits and the parent",
    async () => {
      writeFileSync(
        join(repo, ".git", "hooks", "post-checkout"),
        "#!/bin/sh\necho retained > f.txt\nexit 1\n",
        { mode: 0o755 },
      );
      await expect(subAgentWorktree.create(repo, "child001")).rejects.toThrow();
      expect(readFileSync(join(repo, "f.txt"), "utf8")).toBe("x\n");
      expect(readFileSync(join(root, ".worktrees", "agent-child001", "f.txt"), "utf8")).toBe(
        "retained\n",
      );
    },
  );

  test.skipIf(process.platform === "win32")(
    "a native checkout does not follow a redirected task parent",
    async () => {
      const alternate = join(root, "other");
      mkdirSync(alternate);
      symlinkSync(alternate, join(root, ".worktrees"), "dir");
      await expect(subAgentWorktree.create(repo, "child001")).rejects.toThrow();
      expect(existsSync(join(alternate, "agent-child001"))).toBe(false);
    },
  );

  test("errors clearly before git tries to check out a branch already used by a worktree", async () => {
    const first = await createWorktree(repo, "dup", "session123456");

    await expect(createWorktree(repo, "dup", "session123456")).rejects.toThrow(
      new RegExp(
        `branch ${first.worktreeBranch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} already checked out at `,
      ),
    );
  });

  test("a failed create never deletes a pre-existing directory at the worktree path", async () => {
    // A leftover directory (e.g. a prior crashed run, or manual work) sits at the
    // exact worktree path this call would use. `git worktree add` will fail with
    // "already exists"; rollback must NOT rm -rf the directory or its contents.
    const slug = "leftover";
    const sessionId = "sess123456";
    const worktreePath = join(root, ".worktrees", `${slug}-${sessionId.slice(0, 8)}`);
    mkdirSync(worktreePath, { recursive: true });
    const precious = join(worktreePath, "uncommitted.txt");
    writeFileSync(precious, "do not delete me\n");

    await expect(createWorktree(repo, slug, sessionId)).rejects.toThrow();

    expect(existsSync(worktreePath)).toBe(true);
    expect(existsSync(precious)).toBe(true);
    expect(readFileSync(precious, "utf-8")).toBe("do not delete me\n");
  });

  test("a failed create keeps the registered worktree that already uses its path", async () => {
    // Same session and slug under another branch prefix: same path, new branch.
    const first = await createWorktree(repo, "same", "sess123456");
    writeFileSync(join(first.worktreePath, "f.txt"), "edited\n");
    writeFileSync(join(first.worktreePath, "draft.txt"), "draft\n");

    await expect(createWorktree(repo, "same", "sess123456", { prefix: "other/" })).rejects.toThrow(
      /already exists/,
    );

    expect(readFileSync(join(first.worktreePath, "f.txt"), "utf8")).toBe("edited\n");
    expect(readFileSync(join(first.worktreePath, "draft.txt"), "utf8")).toBe("draft\n");
    expect(git(first.worktreePath, ["branch", "--show-current"])).toBe(first.worktreeBranch);
    expect(git(repo, ["branch", "--list", "other/*"])).toBe("");
  });

  test("a failed create keeps the registration of a worktree whose directory is away", async () => {
    const first = await createWorktree(repo, "away", "sess123456");
    const moved = join(root, "moved");
    renameSync(first.worktreePath, moved);

    await expect(
      createWorktree(repo, "away", "sess123456", { prefix: "other/" }),
    ).rejects.toThrow();

    renameSync(moved, first.worktreePath);
    expect(git(first.worktreePath, ["branch", "--show-current"])).toBe(first.worktreeBranch);
    expect(git(repo, ["branch", "--list", "other/*"])).toBe("");
  });

  test("a failed create keeps a branch that already exists", async () => {
    git(repo, ["branch", "worktree/taken-sess1234"]);
    const before = git(repo, ["rev-parse", "worktree/taken-sess1234"]);
    await expect(createWorktree(repo, "taken", "sess123456")).rejects.toThrow(/already exists/);
    expect(git(repo, ["rev-parse", "worktree/taken-sess1234"])).toBe(before);
    expect(existsSync(join(root, ".worktrees", "taken-sess1234"))).toBe(false);
  });

  test("a branch created by someone else after the precheck is not rolled back", async () => {
    const taken = "worktree/late-sess1234";
    const original = gitExec.execGit;
    const execute = spyOn(gitExec, "execGit").mockImplementation((cwd, args, ...rest) => {
      // The last read before anything is created.
      if (args.includes("HEAD^{commit}")) git(repo, ["branch", taken]);
      return original(cwd, args, ...rest);
    });
    try {
      await expect(createWorktree(repo, "late", "sess123456")).rejects.toThrow(/already exists/);
    } finally {
      execute.mockRestore();
    }
    expect(git(repo, ["branch", "--list", taken])).toContain(taken);
  });

  test("a failed include copy undoes only this call's directory, registration and branch", async () => {
    const other = await createWorktree(repo, "bystander", "sess123456");
    const moved = join(root, "moved");
    renameSync(other.worktreePath, moved);

    await expect(
      createWorktree(repo, "copy", "sess123456", { include: ["../escape"] }),
    ).rejects.toThrow(/include pattern/);

    expect(existsSync(join(root, ".worktrees", "copy-sess1234"))).toBe(false);
    expect(git(repo, ["branch", "--list", "worktree/copy-*"])).toBe("");
    const list = git(repo, ["worktree", "list", "--porcelain"]);
    expect(list).not.toContain("copy-sess1234");
    expect(list).toContain(other.worktreePath);
  });

  test("an empty directory that already existed is still there after a rollback", async () => {
    const path = join(root, ".worktrees", "empty-sess1234");
    mkdirSync(path, { recursive: true });
    await expect(
      createWorktree(repo, "empty", "sess123456", { include: ["../escape"] }),
    ).rejects.toThrow(/include pattern/);
    expect(readdirSync(path)).toEqual([]);
    expect(git(repo, ["worktree", "list", "--porcelain"])).not.toContain("empty-sess1234");
  });

  for (const mode of ["abort", "failure"] as const) {
    test.skipIf(process.platform === "win32")(
      "a checkout stopped by post-checkout " + mode + " is undone completely",
      async () => {
        const marker = join(root, "hook-started");
        writeFileSync(
          join(repo, ".git", "hooks", "post-checkout"),
          `#!/bin/sh\necho started > ../../hook-started\n${mode === "abort" ? "sleep 5" : "exit 1"}\n`,
          { mode: 0o755 },
        );
        const controller = new AbortController();
        const result = createWorktree(repo, "hook", "sess123456", {
          signal: controller.signal,
        }).then(
          () => "created",
          () => "stopped",
        );
        if (mode === "abort") {
          for (let i = 0; i < 500 && !existsSync(marker); i++) await Bun.sleep(10);
          controller.abort();
        }
        expect(await result).toBe("stopped");
        expect(existsSync(marker)).toBe(true);
        expect(existsSync(join(root, ".worktrees", "hook-sess1234"))).toBe(false);
        expect(git(repo, ["branch", "--list", "worktree/hook-*"])).toBe("");
        expect(git(repo, ["worktree", "list", "--porcelain"])).not.toContain("hook-sess1234");
      },
    );
  }

  test.skipIf(process.platform === "win32")(
    "a checkout stopped while git writes files leaves nothing, so the name can be used again",
    async () => {
      writeFileSync(join(repo, ".gitattributes"), "*.slow filter=slow\n");
      for (let i = 0; i < 40; i++) writeFileSync(join(repo, `${i}.slow`), `${i}\n`);
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-q", "-m", "slow files"]);
      git(repo, ["config", "filter.slow.smudge", "sleep 0.02; cat"]);
      const path = join(root, ".worktrees", "stop-sess1234");
      const controller = new AbortController();
      const result = createWorktree(repo, "stop", "sess123456", {
        signal: controller.signal,
      }).then(
        () => "created",
        () => "stopped",
      );
      for (let i = 0; i < 1000 && !existsSync(join(path, "0.slow")); i++) await Bun.sleep(5);
      controller.abort();
      expect(await result).toBe("stopped");
      await Bun.sleep(300);
      expect(existsSync(path)).toBe(false);
      expect(git(repo, ["branch", "--list", "worktree/stop-*"])).toBe("");
      git(repo, ["config", "filter.slow.smudge", "cat"]);
      await createWorktree(repo, "stop", "sess123456");
      expect(existsSync(join(path, "0.slow"))).toBe(true);
    },
  );

  test.skipIf(process.platform === "win32")(
    "a symlinked worktree directory still finds its lock and its other sessions",
    async () => {
      mkdirSync(join(root, "elsewhere"));
      symlinkSync(join(root, "elsewhere"), join(root, ".worktrees"));
      const wt = await createWorktree(repo, "linked", "sess123456");
      const owner = { sessionId: "sess123456", root: wt.worktreePath };
      const listed = (
        await listWorktreesFast(repo, {
          workspaceOwners: [
            { sessionId: owner.sessionId, workspace: { root: owner.root, kind: "worktree" } },
          ],
        })
      ).find((entry) => entry.branch === wt.worktreeBranch);
      expect(listed?.occupiedBySessionIds).toEqual(["sess123456"]);
      lockWorktree(wt.worktreePath, "run");
      unlockWorktree(wt.worktreePath);
      expect(removeWorktree(wt.worktreePath)).toEqual({ dirRemoved: true });
    },
  );

  test.skipIf(process.platform === "win32")(
    "a rollback keeps a checkout that already holds a commit",
    async () => {
      writeFileSync(
        join(repo, ".git", "hooks", "post-checkout"),
        "#!/bin/sh\ngit commit -q --allow-empty -m kept\n",
        { mode: 0o755 },
      );
      await expect(
        createWorktree(repo, "commit", "sess123456", { include: ["../escape"] }),
      ).rejects.toThrow(/include pattern.*kept/s);
      const path = join(root, ".worktrees", "commit-sess1234");
      expect(git(path, ["log", "-1", "--format=%s"])).toBe("kept");
      expect(git(path, ["branch", "--show-current"])).toBe("worktree/commit-sess1234");
    },
  );

  test("a concurrent duplicate create never rolls back the winner's worktree, branch or files", async () => {
    // Two identical requests (e.g. a repeated Enter) race for the same path and
    // branch. The loser must fail without deleting what the winner created.
    const results = await Promise.allSettled([
      createWorktree(repo, "race", "race123456").then((wt) => {
        writeFileSync(join(wt.worktreePath, "uncommitted.txt"), "keep me\n");
        return wt;
      }),
      createWorktree(repo, "race", "race123456").then((wt) => {
        writeFileSync(join(wt.worktreePath, "uncommitted.txt"), "keep me\n");
        return wt;
      }),
    ]);

    const winners = results.filter((result) => result.status === "fulfilled");
    expect(winners).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const winner = (
      winners[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof createWorktree>>>
    ).value;
    expect(existsSync(winner.worktreePath)).toBe(true);
    expect(readFileSync(join(winner.worktreePath, "uncommitted.txt"), "utf8")).toBe("keep me\n");
    expect(git(repo, ["branch", "--list", winner.worktreeBranch])).toContain(winner.worktreeBranch);
    expect(git(repo, ["worktree", "list", "--porcelain"])).toContain(winner.worktreePath);
  });

  test("resolves workspace exports and private dependencies independently in each checkout", async () => {
    // Unique names keep an ancestor's node_modules from satisfying either import.
    const lib = basename(root).toLowerCase();
    const privateDep = `${lib}-private`;
    const consumer = join("packages", "consumer");
    const provider = join("packages", "lib");
    const source = join(provider, "index.cjs");
    const privateModules = join(consumer, "node_modules");
    mkdirSync(join(repo, provider), { recursive: true });
    mkdirSync(join(repo, consumer), { recursive: true });
    writeFileSync(join(repo, "package.json"), '{"private":true,"workspaces":["packages/*"]}');
    writeFileSync(
      join(repo, provider, "package.json"),
      JSON.stringify({ name: lib, version: "1.0.0", exports: "./index.cjs" }),
    );
    writeFileSync(join(repo, source), 'module.exports = "main";');
    writeFileSync(
      join(repo, consumer, "package.json"),
      JSON.stringify({
        name: "consumer",
        dependencies: { [lib]: "workspace:*", [privateDep]: "1.0.0" },
      }),
    );
    writeFileSync(
      join(repo, consumer, "index.cjs"),
      `function read(name) {
  try { return require(name); } catch (err) {
    if (err.code === "MODULE_NOT_FOUND") return "missing";
    throw err;
  }
}
console.log(read("${lib}"), read("${privateDep}"));`,
    );
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    git(repo, ["add", ".gitignore", "package.json", "packages"]);
    git(repo, ["commit", "-qm", "two workspaces"]);

    // Build the local dependency layout directly, without a registry or lifecycle scripts.
    function provision(checkout: string, value: string) {
      mkdirSync(join(checkout, "node_modules"));
      symlinkSync(
        join(checkout, provider),
        join(checkout, "node_modules", lib),
        process.platform === "win32" ? "junction" : "dir",
      );
      const dep = join(checkout, privateModules, privateDep);
      mkdirSync(dep, { recursive: true });
      writeFileSync(join(dep, "index.js"), `module.exports = "${value}";`);
    }
    function consume(cwd: string) {
      return execFileSync("node", ["--no-global-search-paths", join(consumer, "index.cjs")], {
        cwd,
        encoding: "utf8",
      }).trim();
    }

    provision(repo, "main-private");
    expect(consume(repo)).toBe("main main-private");
    const { worktreePath } = await createWorktree(repo, "mono", "abcd1234ef");
    writeFileSync(join(worktreePath, source), 'module.exports = "worktree";');
    expect(consume(worktreePath)).toBe("missing missing");
    for (const path of ["node_modules", privateModules, join(provider, "node_modules")]) {
      expect(lstatSync(join(worktreePath, path), { throwIfNoEntry: false })).toBeUndefined();
    }

    provision(worktreePath, "worktree-private");
    expect(consume(worktreePath)).toBe("worktree worktree-private");
    expect(consume(repo)).toBe("main main-private");
    for (const checkout of [repo, worktreePath]) {
      expect(lstatSync(join(checkout, "node_modules")).isDirectory()).toBe(true);
      expect(realpathSync(join(checkout, "node_modules", lib))).toBe(
        realpathSync(join(checkout, provider)),
      );
      expect(lstatSync(join(checkout, privateModules)).isDirectory()).toBe(true);
    }
  });

  test("shares other large directories without creating packages absent from the checkout", async () => {
    const shared = [".venv", "vendor", ".pnpm-store"];
    for (const dir of shared) mkdirSync(join(repo, dir));
    mkdirSync(join(repo, "packages", "desktop", "node_modules", "electron"), { recursive: true });
    mkdirSync(join(repo, "packages", "cdp"), { recursive: true });

    const wt = await createWorktree(repo, "shared", "abcd1234ef");
    const bare = await createWorktree(repo, "bare", "abcd1234ef", { checkoutOnly: true });
    for (const dir of shared) {
      expect(lstatSync(join(wt.worktreePath, dir)).isSymbolicLink()).toBe(true);
      expect(realpathSync(join(wt.worktreePath, dir))).toBe(realpathSync(join(repo, dir)));
      expect(existsSync(join(bare.worktreePath, dir))).toBe(false);
    }
    expect(existsSync(join(wt.worktreePath, "packages"))).toBe(false);
    expect(existsSync(join(repo, "packages", "desktop", "node_modules", "electron"))).toBe(true);
  });

  test("removeBranch=true deletes managed branches with the default prefix", async () => {
    const wt = await createWorktree(repo, "feat", "abcd1234ef");
    expect(existsSync(wt.worktreePath)).toBe(true);
    expect(git(repo, ["branch", "--list", wt.worktreeBranch])).toContain("feat");

    removeWorktree(wt.worktreePath, true, { force: true });

    expect(existsSync(wt.worktreePath)).toBe(false);
    expect(git(repo, ["branch", "--list", wt.worktreeBranch])).toBe("");
  });

  test("removeBranch=true allows configured prefixes and historical worktree prefixes", async () => {
    const custom = await createWorktree(repo, "custom", "abcd1234ef", { prefix: "agent/" });
    removeWorktree(custom.worktreePath, true, { prefix: "agent/", force: true });
    expect(git(repo, ["branch", "--list", custom.worktreeBranch])).toBe("");

    const historical = await createWorktree(repo, "old", "abcd1234ef");
    removeWorktree(historical.worktreePath, true, { prefix: "agent/", force: true });
    expect(git(repo, ["branch", "--list", historical.worktreeBranch])).toBe("");
  });

  test("removeBranch=true refuses external branches", () => {
    const externalPath = join(repo, "..", ".worktrees", "external-crud");
    git(repo, ["worktree", "add", "-b", "external/feature", externalPath]);

    expect(() => removeWorktree(externalPath, true, { prefix: "agent/", force: true })).toThrow(
      /refusing to delete non-CodeShell worktree branch/i,
    );
    expect(existsSync(externalPath)).toBe(true);
  });

  test("removal without force keeps untracked work that status config hides", async () => {
    git(repo, ["config", "status.showUntrackedFiles", "no"]);
    const wt = await createWorktree(repo, "late", "abcd1234ef");
    const { head } = inspectWorktreeChanges(wt.worktreePath, wt.baseRef, wt.worktreeBranch);
    // Work that appears between the check and the removal.
    writeFileSync(join(wt.worktreePath, "late.txt"), "late\n");

    expect(() => removeWorktree(wt.worktreePath)).toThrow(/untracked/);
    expect(() => removeWorktree(wt.worktreePath, true, { expectedHead: head })).toThrow(
      /untracked/,
    );
    expect(readFileSync(join(wt.worktreePath, "late.txt"), "utf8")).toBe("late\n");
    expect(git(repo, ["branch", "--list", wt.worktreeBranch])).toContain(wt.worktreeBranch);

    removeWorktree(wt.worktreePath, true, { force: true });
    expect(existsSync(wt.worktreePath)).toBe(false);
    expect(git(repo, ["branch", "--list", wt.worktreeBranch])).toBe("");
  });

  test("removal without force keeps ignored files and names them", async () => {
    writeFileSync(join(repo, ".gitignore"), "*.log\n");
    git(repo, ["add", ".gitignore"]);
    git(repo, ["commit", "-q", "-m", "ignore logs"]);
    const wt = await createWorktree(repo, "ignored", "abcd1234ef");
    const inspect = () => inspectWorktreeChanges(wt.worktreePath, wt.baseRef, wt.worktreeBranch);
    const { head, hasChanges } = inspect();
    expect(hasChanges).toBe(false);
    // Work that appears between the check and the removal.
    for (let index = 10; index < 22; index += 1)
      writeFileSync(join(wt.worktreePath, `run-${index}.log`), "output\n");
    expect(inspect()).toMatchObject({ uncommitted: false, commitsAhead: 0, hasChanges: true });

    expect(() => removeWorktree(wt.worktreePath)).toThrow(/run-10\.log, .*and 2 more/);
    expect(() => removeWorktree(wt.worktreePath, true, { expectedHead: head })).toThrow(
      /run-10\.log/,
    );
    expect(readFileSync(join(wt.worktreePath, "run-10.log"), "utf8")).toBe("output\n");
    expect(git(repo, ["branch", "--list", wt.worktreeBranch])).toContain(wt.worktreeBranch);

    removeWorktree(wt.worktreePath, true, { force: true });
    expect(existsSync(wt.worktreePath)).toBe(false);
  });

  test("removal without force keeps a branch that gained a commit after the check", async () => {
    const wt = await createWorktree(repo, "moved", "abcd1234ef");
    const { head } = inspectWorktreeChanges(wt.worktreePath, wt.baseRef, wt.worktreeBranch);
    git(wt.worktreePath, ["commit", "-q", "--allow-empty", "-m", "late commit"]);

    expect(removeWorktree(wt.worktreePath, true, { expectedHead: head })).toMatchObject({
      dirRemoved: true,
      branchDeleted: false,
    });
    expect(git(repo, ["log", "-1", "--format=%s", wt.worktreeBranch])).toBe("late commit");
    expect(() => removeWorktree(wt.worktreePath, true)).toThrow();
  });

  test("inspection reports a missing base, another branch and a detached HEAD as changes", async () => {
    const wt = await createWorktree(repo, "inspect", "abcd1234ef");
    const inspect = (base: string | undefined = wt.baseRef) =>
      inspectWorktreeChanges(wt.worktreePath, base, wt.worktreeBranch);
    expect(inspect()).toMatchObject({ uncommitted: false, commitsAhead: 0, hasChanges: false });
    expect(inspectWorktreeChanges(wt.worktreePath, undefined, wt.worktreeBranch)).toMatchObject({
      commitsAhead: undefined,
      hasChanges: true,
    });
    git(wt.worktreePath, ["switch", "-q", "-c", "worktree/else"]);
    expect(inspect()).toMatchObject({ detachedHead: false, hasChanges: true });
    git(wt.worktreePath, ["checkout", "-q", "--detach"]);
    expect(inspect()).toMatchObject({ detachedHead: true, hasChanges: true });

    // Discarding this worktree must not take a branch it merely visited.
    git(wt.worktreePath, ["switch", "-q", "worktree/else"]);
    removeWorktree(wt.worktreePath, true, { force: true, branch: wt.worktreeBranch });
    expect(git(repo, ["branch", "--list", "worktree/*"])).toBe("worktree/else");
  });

  test("creates from an explicit base ref and records its immutable base commit", async () => {
    const original = git(repo, ["branch", "--show-current"]);
    git(repo, ["checkout", "-q", "-b", "stable"]);
    writeFileSync(join(repo, "stable.txt"), "from stable\n");
    git(repo, ["add", "stable.txt"]);
    git(repo, ["commit", "-q", "-m", "stable base"]);
    const stableCommit = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-q", original]);

    const wt = await createWorktree(repo, "based", "base123456", { baseRef: "stable" });

    expect(readFileSync(join(wt.worktreePath, "stable.txt"), "utf8")).toBe("from stable\n");
    expect(wt.baseRef).toBe(stableCommit);
    expect(wt.baseRefLabel).toBe("stable");
    removeWorktree(wt.worktreePath, true, { force: true });
  });

  test.each(["leaf", "parent"])("refuses an include through a target %s symlink", (kind) => {
    const destination = join(root, "destination");
    const outside = join(root, "outside");
    mkdirSync(destination);
    mkdirSync(outside);
    writeFileSync(join(outside, "secret"), "untouched");
    writeFileSync(join(repo, ".gitignore"), "config/\n");
    writeFileSync(join(repo, ".worktreeinclude"), "config/*\n");
    mkdirSync(join(repo, "config"));
    writeFileSync(join(repo, "config", "secret"), "replacement");
    if (kind === "parent") symlinkSync(outside, join(destination, "config"), "dir");
    else {
      mkdirSync(join(destination, "config"));
      symlinkSync(join(outside, "secret"), join(destination, "config", "secret"));
    }
    expect(() => copyWorktreeIncludes(repo, destination, undefined)).toThrow();
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("untouched");
  });

  test("copies gitignored files selected by .worktreeinclude and explicit include patterns", async () => {
    writeFileSync(join(repo, ".gitignore"), ".env\nsecrets/\nlocal/\n");
    writeFileSync(join(repo, ".worktreeinclude"), ".env\nsecrets/*.json\n");
    git(repo, ["add", ".gitignore", ".worktreeinclude"]);
    git(repo, ["commit", "-q", "-m", "worktree include policy"]);
    writeFileSync(join(repo, ".env"), "TOKEN=test\n");
    mkdirSync(join(repo, "secrets"));
    writeFileSync(join(repo, "secrets", "app.json"), "{}\n");
    writeFileSync(join(repo, "secrets", "skip.txt"), "skip\n");
    mkdirSync(join(repo, "local"));
    writeFileSync(join(repo, "local", "override.json"), '{"local":true}\n');

    const wt = await createWorktree(repo, "includes", "incl123456", {
      include: ["local/*.json"],
    });

    expect(readFileSync(join(wt.worktreePath, ".env"), "utf8")).toBe("TOKEN=test\n");
    expect(readFileSync(join(wt.worktreePath, "secrets", "app.json"), "utf8")).toBe("{}\n");
    expect(existsSync(join(wt.worktreePath, "secrets", "skip.txt"))).toBe(false);
    expect(readFileSync(join(wt.worktreePath, "local", "override.json"), "utf8")).toContain(
      "local",
    );
    expect(wt.includedFiles?.sort()).toEqual([".env", "local/override.json", "secrets/app.json"]);
    removeWorktree(wt.worktreePath, true, { force: true });
  });

  test("worktree locks block cleanup until the DriveAgent owner unlocks", async () => {
    const wt = await createWorktree(repo, "locked", "lock123456");
    lockWorktree(wt.worktreePath, "test owner");

    expect(() => removeWorktree(wt.worktreePath, true, { force: true })).toThrow(/locked/i);
    expect(existsSync(wt.worktreePath)).toBe(true);

    unlockWorktree(wt.worktreePath);
    removeWorktree(wt.worktreePath, true, { force: true });
    expect(existsSync(wt.worktreePath)).toBe(false);
  });
});
