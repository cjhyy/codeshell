import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FileHistory } from "../packages/core/src/session/file-history.js";

const fixture = fileURLToPath(new URL("./fixtures/limited-file-tool.ts", import.meta.url));
const original = "original content\n";
const large = "one line of a large file\n".repeat(5_000);

let root: string;
let cwd: string;
let sessionDir: string;
let file: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "file-tool-write-failure-")));
  cwd = join(root, "work");
  sessionDir = join(root, "session");
  file = join(cwd, "notes.txt");
  mkdirSync(cwd);
  mkdirSync(sessionDir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The child cannot grow a file past 64 KB (32 KB in some shells). */
function runLimited(toolName: string, args: Record<string, unknown> = {}) {
  const callFile = join(root, "call.json");
  writeFileSync(callFile, JSON.stringify({ toolName, args }));
  const limited = ["-c", `ulimit -f 64 || exit 3; exec "$@"`, "limited"];
  const child = spawnSync(
    "sh",
    [...limited, process.execPath, "run", fixture, cwd, sessionDir, callFile],
    { encoding: "utf8", timeout: 25_000 },
  );
  expect(child.status, child.stderr).toBe(0);
  return JSON.parse(child.stdout.trim().split("\n").at(-1)!);
}

describe.skipIf(process.platform === "win32")("a file that cannot be written completely", () => {
  test.each([
    ["Write", { content: large }],
    ["Edit", { old_string: "original", new_string: large }],
  ])("%s leaves the previous content in place", (tool, args) => {
    writeFileSync(file, original, { mode: 0o640 });

    const result = runLimited(tool, { file_path: file, ...args });

    expect(result.isError).toBe(true);
    expect(result.error).toContain("EFBIG");
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(statSync(file).mode & 0o777).toBe(0o640);
    expect(readdirSync(cwd)).toEqual(["notes.txt"]);
  });

  test("Write leaves both names of a hard-linked file intact", () => {
    const other = join(cwd, "other-name.txt");
    writeFileSync(file, original);
    linkSync(file, other);

    expect(runLimited("Write", { file_path: file, content: large }).isError).toBe(true);

    expect(readFileSync(other, "utf8")).toBe(original);
    expect(statSync(file).ino).toBe(statSync(other).ino);
    expect(readdirSync(cwd).sort()).toEqual(["notes.txt", "other-name.txt"]);
  });

  test("Write does not leave part of a new file behind", () => {
    expect(runLimited("Write", { file_path: file, content: large }).isError).toBe(true);

    expect(readdirSync(cwd)).toEqual([]);
  });

  test("NotebookEdit leaves the notebook as it was", () => {
    const notebook = join(cwd, "analysis.ipynb");
    const content = JSON.stringify({
      cells: [{ cell_type: "markdown", source: [large], metadata: {} }],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 4,
    });
    writeFileSync(notebook, content);

    const args = { file_path: notebook, action: "insert", source: "print(1)" };
    expect(runLimited("NotebookEdit", args).isError).toBe(true);

    expect(readFileSync(notebook, "utf8")).toBe(content);
    expect(readdirSync(cwd)).toEqual(["analysis.ipynb"]);
  });

  test("ApplyPatch leaves every file of the patch as it was", () => {
    const largeFile = join(cwd, "large.txt");
    writeFileSync(file, original);
    writeFileSync(largeFile, `first line\n${large}`);

    const result = runLimited("ApplyPatch", {
      patch:
        "*** Begin Patch\n*** Update File: notes.txt\n-original content\n+changed content\n" +
        "*** Update File: large.txt\n-first line\n+changed line\n*** End Patch\n",
    });

    expect(result.isError).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(readFileSync(largeFile, "utf8")).toBe(`first line\n${large}`);
    expect(readdirSync(cwd).sort()).toEqual(["large.txt", "notes.txt"]);
  });

  test("ApplyPatch names the files it could not put back", () => {
    const largeFile = join(cwd, "large.txt");
    const longLine = "x".repeat(100_000);
    writeFileSync(file, `${longLine}\nend\n`);
    writeFileSync(largeFile, `first line\n${large}`);

    const result = runLimited("ApplyPatch", {
      patch:
        `*** Begin Patch\n*** Update File: notes.txt\n-${longLine}\n+short\n` +
        "*** Update File: large.txt\n-first line\n+changed line\n*** End Patch\n",
    });

    expect(result.isError).toBe(true);
    expect(result.error).toContain("could not be put back");
    expect(result.error).toContain(file);
    expect(result.error).not.toContain(largeFile);
    expect(readFileSync(file, "utf8")).toBe("short\nend\n");
    expect(readFileSync(largeFile, "utf8")).toBe(`first line\n${large}`);
  });

  test("undo keeps the edited file when the backup cannot be restored", () => {
    writeFileSync(file, large);
    FileHistory.loadFromDir(sessionDir).saveSnapshot(file, 1);
    writeFileSync(file, "edited\n");

    expect(runLimited("undo")).toEqual([{ filePath: file, ok: false }]);

    expect(readFileSync(file, "utf8")).toBe("edited\n");
    expect(readdirSync(cwd)).toEqual(["notes.txt"]);
  });
});
