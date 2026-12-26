import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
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
import { InvestigationGuard } from "../packages/core/src/tool-system/investigation-guard.js";
import { fileTools } from "./fixtures/file-tools.js";

let cwd: string;

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "file-tool-changed-")));
  save("one\ntwo\n");
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const path = () => join(cwd, "notes.txt");
const save = (content: string) => writeFileSync(path(), content);
const saved = () => readFileSync(path(), "utf8");

function session(sessionId: string) {
  const run = fileTools({ cwd, sessionId }, undefined, new InvestigationGuard());
  return (tool: string, args: Record<string, unknown> = {}) =>
    run(tool, { file_path: path(), ...args });
}

describe("Write on a file that changed since the session saw it", () => {
  test("keeps the change until the session has read it, however often that happens", async () => {
    const run = session("reader");
    await run("Read", { limit: 1 });

    for (const change of ["2", "3", "4"]) {
      save(`one\n${change}\n`);
      const refused = await run("Write", { content: "ONE\ntwo\n" });
      expect(refused.isError).toBe(true);
      expect(refused.error).toContain("has changed since you last read or wrote it");
      expect(saved()).toBe(`one\n${change}\n`);

      expect((await run("Read", { limit: 1 })).error).toBeUndefined();
      expect((await run("Write", { content: `ONE\n${change}\n` })).error).toBeUndefined();
      expect(saved()).toBe(`ONE\n${change}\n`);
    }
  });

  test("notices a change that left size and modification time alone", async () => {
    const run = session("same-time");
    const { atime, mtime } = statSync(path());
    await run("Read");
    save("one\nTWO\n");
    utimesSync(path(), atime, mtime);

    expect((await run("Write", { content: "1\n" })).isError).toBe(true);
    expect((await run("Read")).result).toContain("TWO");
    expect((await run("Write", { content: "1\n" })).error).toBeUndefined();
  });

  test("does not take an Edit elsewhere in the file for having seen the change", async () => {
    const run = session("editor");
    await run("Read");
    save("one\nTWO\n");
    const edit = { old_string: "one", new_string: "ONE" };
    expect((await run("Edit", edit)).error).toBeUndefined();

    expect((await run("Write", { content: "ONE\ntwo\n" })).isError).toBe(true);
    expect(saved()).toBe("ONE\nTWO\n");
  });

  test("notices it under another name of the file, and when another session made it", async () => {
    symlinkSync(path(), join(cwd, "link.txt"));
    const first = session("first");
    const second = session("second");
    await first("Read", { file_path: join(cwd, "link.txt") });

    // This one never read the file, so it has nothing to compare with.
    expect((await second("Write", { content: "theirs\n" })).error).toBeUndefined();
    expect((await first("Write", { content: "ours\n" })).isError).toBe(true);
    expect((await second("Write", { content: "theirs again\n" })).error).toBeUndefined();
    expect(saved()).toBe("theirs again\n");
  });

  test("does not mistake the session's own changes for somebody else's", async () => {
    const run = session("own");
    await run("Read");
    await run("Edit", { old_string: "one", new_string: "1" });
    expect((await run("Write", { content: "1\n2\n" })).error).toBeUndefined();
    expect((await run("Write", { content: "1\n2\n3\n" })).error).toBeUndefined();
    expect(saved()).toBe("1\n2\n3\n");
  });
});
