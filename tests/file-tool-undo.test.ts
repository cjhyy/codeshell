import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODING_TOOLS } from "../packages/coding/src/index.js";
import { createCodingModule } from "../packages/coding/src/index.capability.js";
import { registerFileHistoryHook } from "../packages/core/src/engine/file-history-hook.js";
import { HookRegistry } from "../packages/core/src/hooks/registry.js";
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
function startTurn() {
  const hooks = new HookRegistry();
  registerFileHistoryHook({
    hooks,
    cwd,
    sessionDir,
    getTurnSeq: () => 1,
    contributions: createCodingModule().engine!.fileHistory,
  });
  const executor = new ToolExecutor(
    new ToolRegistry({ toolCatalog: [...BUILTIN_TOOLS, ...CODING_TOOLS] }),
    new PermissionClassifier([], "bypassPermissions"),
    hooks,
  );
  executor.setContext({ cwd } as ToolContext);
  return (toolName: string, args: Record<string, unknown>) =>
    executor.executeSingle({ id: `call-${++calls}`, toolName, args });
}

const patch = (...lines: string[]) => ({
  patch: `*** Begin Patch\n${lines.join("\n")}\n*** End Patch\n`,
});

const write = (name: string, content: string) => writeFileSync(join(cwd, name), content);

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
