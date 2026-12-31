import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodingModule } from "../packages/coding/src/index.capability.js";
import { registerFileHistoryHook } from "../packages/core/src/engine/file-history-hook.js";
import { HookRegistry } from "../packages/core/src/hooks/registry.js";
import { FileHistory } from "../packages/core/src/session/file-history.js";
import { fileTools, patch } from "./fixtures/file-tools.js";

let root: string;
let cwd: string;
let sessionDir: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "file-tool-undo-")));
  cwd = join(root, "work");
  sessionDir = join(root, "session");
  mkdirSync(cwd);
  mkdirSync(sessionDir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** One conversation turn, with the backup hook that the engine registers. */
function startTurn(turnSeq = 1, workspace = cwd) {
  const hooks = new HookRegistry();
  registerFileHistoryHook({
    hooks,
    cwd: workspace,
    sessionDir,
    getTurnSeq: () => turnSeq,
    contributions: createCodingModule().engine!.fileHistory,
  });
  return fileTools({ cwd: workspace }, hooks);
}

function undo(): void {
  const history = FileHistory.loadFromDir(sessionDir);
  const plan = history.getLatestTurnUndoPlan();
  const results = history.undoLatestTurn(plan?.snapshots ?? []);
  expect(results.filter((result) => !result.ok)).toEqual([]);
}

function redo(): void {
  const history = FileHistory.loadFromDir(sessionDir);
  const results = history.redoLatestTurn(history.getLatestRedoRecords());
  expect(results.map((result) => result.ok)).toEqual([true]);
}

/** Every file below the workspace with its content. */
function files(): Record<string, string> {
  const names = readdirSync(cwd, { recursive: true, encoding: "utf8" }).sort();
  return Object.fromEntries(
    names
      .filter((name) => lstatSync(join(cwd, name)).isFile())
      .map((name) => [name, readFileSync(join(cwd, name), "utf8")]),
  );
}

const write = (name: string, content: string | Uint8Array) =>
  writeFileSync(join(cwd, name), content);

describe("undoing what the file tools did", () => {
  test("takes back everything one patch did", async () => {
    write("update.txt", "before\n");
    write("source.txt", "moved\n");
    write("delete.txt", "deleted\n");
    const original = files();

    const result = await startTurn()(
      "ApplyPatch",
      patch(
        "*** Add File: added.txt",
        "+one",
        "*** Add File: nested/added.txt",
        "+two",
        "*** Update File: update.txt",
        "-before",
        "+after",
        "*** Update File: source.txt",
        "*** Move to: nested/moved.txt",
        "-moved",
        "+moved and changed",
        "*** Delete File: delete.txt",
      ),
    );

    expect(result.error).toBeUndefined();
    expect(result.result).not.toContain("cannot be undone");
    expect(Object.keys(files())).toEqual([
      "added.txt",
      "nested/added.txt",
      "nested/moved.txt",
      "update.txt",
    ]);
    undo();
    expect(files()).toEqual(original);
  });

  test("a refused move leaves both files intact and creates no undo entry", async () => {
    const image = Uint8Array.from([0x89, 0x50, 0xff, 0x00]);
    write("source.txt", "source\n");
    write("target.png", image);

    const result = await startTurn()(
      "ApplyPatch",
      patch("*** Update File: source.txt", "*** Move to: target.png", "-source", "+moved"),
    );

    expect(result.error).toContain("already exists");
    expect(FileHistory.loadFromDir(sessionDir).getLatestTurnUndoPlan()).toBeNull();
    expect(readFileSync(join(cwd, "source.txt"), "utf8")).toBe("source\n");
    expect(Uint8Array.from(readFileSync(join(cwd, "target.png")))).toEqual(image);
  });

  test("brings back a file that was deleted and created again in one turn", async () => {
    write("notes.txt", "original\n");
    const run = startTurn();

    await run("ApplyPatch", patch("*** Delete File: notes.txt"));
    await run("Write", { file_path: join(cwd, "notes.txt"), content: "new\n" });

    undo();
    expect(files()).toEqual({ "notes.txt": "original\n" });
  });

  test("removes a notebook that NotebookEdit created", async () => {
    await startTurn()("NotebookEdit", {
      file_path: "new.ipynb",
      action: "insert",
      source: "print(1)",
    });

    expect(Object.keys(files())).toEqual(["new.ipynb"]);
    undo();
    expect(files()).toEqual({});
  });

  describe.skipIf(process.platform === "win32")("through symbolic links", () => {
    test.each([
      ["Write", () => ({ file_path: join(cwd, "link.txt"), content: "after\n" })],
      ["Edit", () => ({ file_path: "link.txt", old_string: "before", new_string: "after" })],
      ["ApplyPatch", () => patch("*** Update File: link.txt", "-before", "+after")],
    ])("restores the file that %s changed", async (tool, args) => {
      write("real.txt", "before\n");
      symlinkSync("real.txt", join(cwd, "link.txt"));

      const result = await startTurn()(tool, args());

      expect(result.error).toBeUndefined();
      expect(result.result).not.toContain("cannot be undone");
      expect(files()).toEqual({ "real.txt": "after\n" });
      undo();
      expect(files()).toEqual({ "real.txt": "before\n" });
      expect(lstatSync(join(cwd, "link.txt")).isSymbolicLink()).toBe(true);
    });

    test("restores one file that was edited under two names", async () => {
      write("real.txt", "first\n");
      symlinkSync("real.txt", join(cwd, "link.txt"));
      const alias = join(root, "alias");
      symlinkSync(cwd, alias, "dir");
      const run = startTurn(1, alias);

      await run("Edit", { file_path: "real.txt", old_string: "first", new_string: "second" });
      await run("Edit", { file_path: "link.txt", old_string: "second", new_string: "third" });

      expect(files()).toEqual({ "real.txt": "third\n" });
      undo();
      expect(files()).toEqual({ "real.txt": "first\n" });
    });

    test("does not mix up files when a linked folder leads elsewhere now", async () => {
      for (const folder of ["first", "second"]) {
        mkdirSync(join(cwd, folder));
        write(`${folder}/notes.txt`, `${folder}\n`);
      }
      const link = join(cwd, "current");
      symlinkSync("first", link, "dir");
      const edit = (file_path: string, old_string: string) => ({
        file_path,
        old_string,
        new_string: "changed",
      });
      await startTurn(1)("Edit", edit("current/notes.txt", "first"));
      rmSync(link);
      symlinkSync("second", link, "dir");

      await startTurn(2)("Edit", edit("first/notes.txt", "changed"));
      await startTurn(3)("Edit", { ...edit("first/notes.txt", "changed"), new_string: "again" });

      undo();
      expect(readFileSync(join(cwd, "first/notes.txt"), "utf8")).toBe("changed\n");
      expect(readFileSync(join(cwd, "second/notes.txt"), "utf8")).toBe("second\n");
    });

    test("says that a deleted link cannot be brought back", async () => {
      write("real.txt", "kept\n");
      symlinkSync("real.txt", join(cwd, "link.txt"));

      const result = await startTurn()("ApplyPatch", patch("*** Delete File: link.txt"));

      expect(existsSync(join(cwd, "link.txt"))).toBe(false);
      expect(files()).toEqual({ "real.txt": "kept\n" });
      expect(result.result).toContain("cannot be undone");
      expect(result.result).toContain(join(cwd, "link.txt"));
    });
  });
});

describe.skipIf(process.platform !== "darwin")("what macOS keeps with a file", () => {
  const TAGS = "com.apple.metadata:_kMDItemUserTags";
  const run = (command: string, ...args: string[]) =>
    execFileSync(command, args, { encoding: "utf8" });

  test.each([
    ["Write", { file_path: "notes.txt", content: "after\n" }],
    ["Edit", { file_path: "notes.txt", old_string: "before", new_string: "after" }],
    ["ApplyPatch", patch("*** Update File: notes.txt", "-before", "+after")],
  ])("stays with it through %s, undo and redo", async (tool, args) => {
    const file = join(cwd, "notes.txt");
    write("notes.txt", "before\n");
    run("/usr/bin/xattr", "-w", TAGS, "Fixture tag", file);
    run("/bin/chmod", "+a", "everyone allow read", file);
    utimesSync(file, 1_600_000_000, 1_600_000_000);
    const kept = () => ({
      tags: run("/usr/bin/xattr", "-p", TAGS, file).trim(),
      access: run("/bin/ls", "-le", file).split("\n").slice(1, -1),
      created: statSync(file).birthtimeMs,
    });
    const original = kept();
    expect(original).toEqual({
      tags: "Fixture tag",
      access: [" 0: group:everyone allow read"],
      created: 1_600_000_000_000,
    });

    expect((await startTurn()(tool, args)).error).toBeUndefined();
    expect(files()).toEqual({ "notes.txt": "after\n" });
    expect(kept()).toEqual(original);

    undo();
    expect(files()).toEqual({ "notes.txt": "before\n" });
    expect(kept()).toEqual(original);

    redo();
    expect(files()).toEqual({ "notes.txt": "after\n" });
    expect(kept()).toEqual(original);
  });
});

describe("a change without a backup", () => {
  // A damaged index is never overwritten, so nothing can be recorded in it.
  beforeEach(() => {
    mkdirSync(join(sessionDir, "file-history"));
    writeFileSync(join(sessionDir, "file-history", "index.json"), "{ damaged");
  });

  test.each([
    ["Edit", "notes.txt", { file_path: "notes.txt", old_string: "old", new_string: "new" }],
    ["Write", "notes.txt", { file_path: "notes.txt", content: "new\n" }],
    ["Write", "created.txt", { file_path: "created.txt", content: "new\n" }],
    ["ApplyPatch", "notes.txt", patch("*** Update File: notes.txt", "-old", "+new")],
    ["ApplyPatch", "created.txt", patch("*** Add File: created.txt", "+new")],
  ])("%s still changes %s, and says that this cannot be undone", async (tool, name, args) => {
    write("notes.txt", "old\n");

    const result = await startTurn()(tool, args);

    expect(result.isError).toBeFalsy();
    expect(readFileSync(join(cwd, name), "utf8")).toBe("new\n");
    expect(result.result).toContain("cannot be undone");
    expect(result.result).toContain(`${join(cwd, name)} (`);
    expect(result.result).toContain("JSON");
  });
});

describe("Add File", () => {
  test("refuses a file that already exists and leaves the whole patch unapplied", async () => {
    write("existing.txt", "content that was here first\n");
    write("other.txt", "before\n");
    const original = files();

    const result = await startTurn()(
      "ApplyPatch",
      patch(
        "*** Update File: other.txt",
        "-before",
        "+after",
        "*** Add File: existing.txt",
        "+replacement",
      ),
    );

    expect(result.isError).toBe(true);
    expect(result.error).toContain("already exists");
    expect(files()).toEqual(original);
  });
});

test("stopping ApplyPatch keeps undo for all files changed even after the turn closes", async () => {
  const { ToolRegistry } = await import("../packages/core/src/tool-system/registry.js");
  const { ToolExecutor } = await import("../packages/core/src/tool-system/executor.js");
  const { PermissionClassifier } = await import("../packages/core/src/tool-system/permission.js");
  const { applyPatch } = await import("../packages/coding/src/tools/apply-patch/applier.js");
  const { parsePatch } = await import("../packages/coding/src/tools/apply-patch/parser.js");
  const names = Array.from({ length: 30 }, (_, i) => i + ".txt");
  for (const name of [...names, "unchanged"]) writeFileSync(join(cwd, name), "old\n");
  const lines = names.flatMap((name) => ["*** Update File: " + name, "-old", "+new"]);
  const hooks = new HookRegistry();
  const registry = new ToolRegistry({ builtinTools: [] });
  const stop = new AbortController();
  let release!: () => void;
  const resume = new Promise<void>((resolve) => {
    release = resolve;
  });
  let finished!: Promise<unknown>;
  registry.registerTool(
    {
      name: "ApplyPatch",
      description: "patch",
      inputSchema: { type: "object" },
      source: "builtin",
      permissionDefault: "allow",
    },
    async (args) => {
      const hunks = parsePatch(String(args.patch)).hunks;
      await applyPatch(hunks.slice(0, 1), { cwd });
      stop.abort();
      await resume;
      finished = applyPatch(hunks.slice(1), { cwd });
      await finished;
      return "ok";
    },
  );
  const executor = new ToolExecutor(
    registry,
    new PermissionClassifier([], "bypassPermissions"),
    hooks,
  );
  executor.setSignal(stop.signal);
  const history = registerFileHistoryHook({
    hooks,
    sessionDir,
    cwd,
    getTurnSeq: () => 1,
    observeCompletion: (observer) => executor.observeCompletion(observer),
    contributions: [
      {
        toolName: "ApplyPatch",
        resolveTargets: () => [...names, "unchanged"].map((name) => join(cwd, name)),
      },
    ],
  });
  const result = await executor.executeSingle({
    id: "patch",
    toolName: "ApplyPatch",
    args: patch(...lines),
  });
  history.dispose();
  release();
  await Promise.resolve();
  await finished;
  await Bun.sleep(0);
  expect(result.isError).toBe(true);
  expect(names.every((name) => readFileSync(join(cwd, name), "utf8") === "new\n")).toBe(true);
  expect(FileHistory.loadFromDir(sessionDir).getLatestTurnUndoPlan()?.filePaths.length ?? 0).toBe(
    30,
  );
  undo();
  expect(names.every((name) => readFileSync(join(cwd, name), "utf8") === "old\n")).toBe(true);
});
