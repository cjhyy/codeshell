import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readLinkedText } from "./workspace-preview.js";

let base: string;
let main: string;
const doc = "docs/todo/session-unification-step2-20261222.md";
const worktree = ".worktrees/session-write-side";

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "workspace-preview-")));
  main = join(base, "main");
  mkdirSync(main);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
const read = (target: string, cwd = main, message = `See [the plan](${target}).`) =>
  readLinkedText(cwd, message, target, () => {});

test("a link into another worktree is unsupported and never answered from the main copy", async () => {
  write(join(main, worktree, doc), "worktree copy");
  expect(await read(`${worktree}/${doc}`)).toEqual({ status: "unsupported" });
  // The short path names a file this workspace does not have.
  expect(await read(doc)).toEqual({ status: "missing" });
  // A same-named file of the main workspace is a different document.
  write(join(main, doc), "main copy");
  expect(await read(`${worktree}/${doc}`)).toEqual({ status: "unsupported" });
  expect(await read(doc)).toEqual({ status: "ok", text: "main copy" });
});

test("the Session that runs in the worktree reads its own copy, by either path", async () => {
  const cwd = join(main, worktree);
  write(join(cwd, doc), "worktree copy");
  expect(await read(doc, cwd)).toEqual({ status: "ok", text: "worktree copy" });
  expect(await read(join(cwd, doc), cwd)).toEqual({ status: "ok", text: "worktree copy" });
  write(join(main, "README.md"), "main copy");
  expect(await read(join(main, "README.md"), cwd)).toEqual({ status: "unsupported" });
});

test("hidden, vendored, outside and symlinked places stay closed", async () => {
  write(join(base, "outside.md"), "secret");
  write(join(main, ".env.md"), "secret");
  write(join(main, "docs/.private/a.md"), "secret");
  write(join(main, "node_modules/pkg/README.md"), "secret");
  symlinkSync(join(base, "outside.md"), join(main, "file.md"));
  symlinkSync(base, join(main, "folder"));
  for (const target of [
    ".env.md",
    "docs/.private/a.md",
    "node_modules/pkg/README.md",
    join(base, "outside.md"),
    "file.md",
    "folder/outside.md",
  ])
    expect([target, await read(target)]).toEqual([target, { status: "unsupported" }]);
});

test("only a link of the message itself is read, and ended access is not an answer", async () => {
  write(join(main, "a.md"), "text");
  expect(await read("a.md", main, "See a.md.")).toEqual({ status: "denied" });
  expect(await read("../main/a.md")).toEqual({ status: "denied" });
  const ended = () => {
    throw Error("revoked");
  };
  await expect(readLinkedText(main, "[a](a.md)", "a.md", ended)).rejects.toThrow("revoked");
});
