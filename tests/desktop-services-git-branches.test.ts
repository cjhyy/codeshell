import { afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

type ElectronMockSessionEntry = {
  session: Electron.Session;
  onFromPartition?: (partition: string) => void;
};

type ElectronMockState = {
  sessions: Map<string, ElectronMockSessionEntry>;
  openExternal: (...args: unknown[]) => Promise<void>;
  openPath: (...args: unknown[]) => Promise<string>;
  showItemInFolder: (...args: unknown[]) => void;
};

const electronMockGlobal = globalThis as typeof globalThis & {
  __codeshellElectronMockState?: ElectronMockState;
};

function createDefaultElectronSession(): Electron.Session {
  return {
    cookies: {
      get: async () => [],
      set: async () => undefined,
    },
    clearStorageData: async () => undefined,
  } as Electron.Session;
}

function electronMockState(): ElectronMockState {
  return (electronMockGlobal.__codeshellElectronMockState ??= {
    sessions: new Map(),
    openExternal: async () => undefined,
    openPath: async () => "",
    showItemInFolder: () => undefined,
  });
}

const electronShellMock = {
  openExternal: (...args: unknown[]) => electronMockState().openExternal(...args),
  openPath: (...args: unknown[]) => electronMockState().openPath(...args),
  showItemInFolder: (...args: unknown[]) => electronMockState().showItemInFolder(...args),
};

const electronSessionMock = {
  fromPartition(partition: string) {
    const entry = electronMockState().sessions.get(partition);
    entry?.onFromPartition?.(partition);
    return entry?.session ?? createDefaultElectronSession();
  },
};

function installElectronMock(): void {
  electronMockState();
  mock.module("electron", () => ({
    app: { isPackaged: false },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (value: string) => Buffer.from(value),
      decryptString: (value: Buffer) => value.toString("utf-8"),
    },
    session: electronSessionMock,
    shell: electronShellMock,
  }));
}

let getGitBranches: typeof import("../packages/desktop/src/main/desktop-services").getGitBranches;
let switchGitBranch: typeof import("../packages/desktop/src/main/desktop-services").switchGitBranch;
let stashAndSwitchGitBranch: typeof import("../packages/desktop/src/main/desktop-services").stashAndSwitchGitBranch;
let dir: string;

async function run(args: string[], cwd = dir): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout;
}

beforeAll(async () => {
  installElectronMock();
  const services = await import("../packages/desktop/src/main/desktop-services");
  getGitBranches = services.getGitBranches;
  switchGitBranch = services.switchGitBranch;
  stashAndSwitchGitBranch = services.stashAndSwitchGitBranch;
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "codeshell-git-branches-"));
  await run(["init", "-b", "main"]);
  await run(["config", "user.email", "test@example.com"]);
  await run(["config", "user.name", "Test User"]);
  await writeFile(join(dir, "README.md"), "hello\n");
  await run(["add", "README.md"]);
  await run(["commit", "-m", "initial"]);
  await run(["branch", "feature/local"]);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("getGitBranches lists local branches and current branch", async () => {
  const branches = await getGitBranches(dir);

  expect(branches.isRepo).toBe(true);
  expect(branches.current).toBe("main");
  expect(branches.branches).toEqual(["feature/local", "main"]);
});

test("getGitBranches reports non-Git directories without throwing", async () => {
  const plain = await mkdtemp(join(tmpdir(), "codeshell-not-git-"));
  try {
    const branches = await getGitBranches(plain);

    expect(branches).toEqual({ isRepo: false, current: null, branches: [] });
  } finally {
    await rm(plain, { recursive: true, force: true });
  }
});

test("switchGitBranch switches only to an existing local branch", async () => {
  const branches = await switchGitBranch(dir, "feature/local");

  expect(branches.current).toBe("feature/local");
  expect((await run(["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe("feature/local");
});

test("switchGitBranch rejects missing branches and keeps current branch", async () => {
  await expect(switchGitBranch(dir, "origin/remote-only")).rejects.toThrow(
    "Local branch not found",
  );

  expect((await run(["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe("main");
});

test("stashAndSwitchGitBranch stashes dirty changes before switching", async () => {
  await writeFile(join(dir, "README.md"), "dirty change\n");
  await writeFile(join(dir, "new-file.txt"), "untracked\n");

  const branches = await stashAndSwitchGitBranch(dir, "feature/local");

  expect(branches.current).toBe("feature/local");
  expect((await run(["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe("feature/local");
  expect((await run(["status", "--porcelain=v1"])).trim()).toBe("");
  expect(await run(["stash", "list"])).toContain(
    "CodeShell auto-stash before switching to feature/local",
  );
});

test("a refused branch switch restores the exact staged and unstaged work above an earlier stash", async () => {
  await writeFile(join(dir, "README.md"), "earlier");
  await run(["stash", "push", "-m", "earlier"]);
  const history = ["stash", "list", "--format=%H %s"];
  const earlier = await run(history);
  await writeFile(join(dir, ".gitignore"), "local.conf\n");
  await run(["add", ".gitignore"]);
  await run(["commit", "-m", "ignore"]);
  await run(["switch", "feature/local"]);
  await writeFile(join(dir, "local.conf"), "tracked");
  await run(["add", "-f", "local.conf"]);
  await run(["commit", "-m", "tracked"]);
  await run(["switch", "main"]);
  await writeFile(join(dir, "local.conf"), "mine");
  await writeFile(join(dir, "README.md"), "staged");
  await run(["add", "README.md"]);
  await writeFile(join(dir, "README.md"), "unsaved");
  await writeFile(join(dir, "new.txt"), "new");
  const before = await run(["status", "--porcelain"]);
  const refused = stashAndSwitchGitBranch(dir, "feature/local");
  await expect(refused).rejects.toThrow("local.conf");
  expect(await run(["status", "--porcelain"])).toBe(before);
  expect(await run(["show", ":README.md"])).toContain("staged");
  expect(await readFile(join(dir, "README.md"), "utf8")).toBe("unsaved");
  expect(await readFile(join(dir, "local.conf"), "utf8")).toBe("mine");
  const backup = (await run(["rev-parse", "refs/stash"])).trim();
  await expect(refused).rejects.toThrow(backup);
  expect(await run(["stash", "list", "--skip=1", "--format=%H %s"])).toBe(earlier);
  expect(await run(["show", backup + ":README.md"])).toBe("unsaved");
  expect(await run(["show", backup + "^2:README.md"])).toBe("staged");
  expect(await run(["show", backup + "^3:new.txt"])).toBe("new");
});

test("a failed switch never drops a stash published from another worktree during recovery", async () => {
  const other = await mkdtemp(join(tmpdir(), "codeshell-occupied-"));
  try {
    await run(["worktree", "add", other, "feature/local"]);
    await writeFile(join(other, "README.md"), "another editor");
    const theirs = (await run(["stash", "create", "other worktree"], other)).trim();
    await writeFile(join(dir, "mine.txt"), "local edit");

    // A checked-out target refuses the switch. Publish independently as soon as
    // our auto-stash appears. Neither snapshot may disappear in either ordering.
    const refused = stashAndSwitchGitBranch(dir, "feature/local");
    let finished = false;
    const failure = refused
      .catch((error: Error) => error)
      .finally(() => {
        finished = true;
      });
    while (!finished && !(await run(["stash", "list"])).includes("CodeShell")) {
      await Bun.sleep(5);
    }
    await run(["stash", "store", "-m", "other worktree", theirs], other);
    const error = await failure;
    expect(error).toBeInstanceOf(Error);
    const ids = (await run(["stash", "list", "--format=%H"])).trim().split("\n");
    expect(ids).toHaveLength(2);
    expect(ids).toContain(theirs);
    const own = ids.find((id) => id !== theirs)!;
    expect((error as Error).message).toContain(own);
    expect(await readFile(join(dir, "mine.txt"), "utf8")).toBe("local edit");
    expect(await run(["show", theirs + ":README.md"])).toBe("another editor");
    expect(await run(["show", own + "^3:mine.txt"])).toBe("local edit");
  } finally {
    await rm(other, { recursive: true, force: true });
  }
});
