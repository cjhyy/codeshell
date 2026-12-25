import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODING_TOOLS } from "../packages/coding/src/index.js";
import { createCodingModule } from "../packages/coding/src/index.capability.js";
import { registerFileHistoryHook } from "../packages/core/src/engine/file-history-hook.js";
import { HookRegistry } from "../packages/core/src/hooks/registry.js";
import { FileHistory } from "../packages/core/src/session/file-history.js";
import { BUILTIN_TOOLS } from "../packages/core/src/tool-system/builtin/index.js";
import type { ToolContext } from "../packages/core/src/tool-system/context.js";
import { ToolExecutor } from "../packages/core/src/tool-system/executor.js";
import { PermissionClassifier } from "../packages/core/src/tool-system/permission.js";
import { ToolRegistry } from "../packages/core/src/tool-system/registry.js";

let root: string;
let cwd: string;
let sessionDir: string;
let calls = 0;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "file-tool-undo-")));
  cwd = join(root, "work");
  sessionDir = join(root, "session");
  mkdirSync(cwd);
  mkdirSync(sessionDir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** One conversation turn with the real tools, executor and backup hook. */
function startTurn(turnSeq = 1, workspace = cwd) {
  const hooks = new HookRegistry();
  registerFileHistoryHook({
    hooks,
    cwd: workspace,
    sessionDir,
    getTurnSeq: () => turnSeq,
    contributions: createCodingModule().engine!.fileHistory,
  });
  const executor = new ToolExecutor(
    new ToolRegistry({ toolCatalog: [...BUILTIN_TOOLS, ...CODING_TOOLS] }),
    new PermissionClassifier([], "bypassPermissions"),
    hooks,
  );
  executor.setContext({ cwd: workspace } as ToolContext);
  return (toolName: string, args: Record<string, unknown>) =>
    executor.executeSingle({ id: `call-${++calls}`, toolName, args });
}

const patch = (...lines: string[]) => ({
  patch: `*** Begin Patch\n${lines.join("\n")}\n*** End Patch\n`,
});

function undo(): void {
  const history = FileHistory.loadFromDir(sessionDir);
  const plan = history.getLatestTurnUndoPlan();
  const results = history.undoLatestTurn(plan?.snapshots ?? []);
  expect(results.filter((result) => !result.ok)).toEqual([]);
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

const write = (name: string, content: string) => writeFileSync(join(cwd, name), content);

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

  test("brings back a file that a move replaced", async () => {
    write("source.txt", "source\n");
    write("target.txt", "content that was here first\n");
    const original = files();

    await startTurn()(
      "ApplyPatch",
      patch("*** Update File: source.txt", "*** Move to: target.txt", "-source", "+moved"),
    );

    expect(files()).toEqual({ "target.txt": "moved\n" });
    undo();
    expect(files()).toEqual(original);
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
