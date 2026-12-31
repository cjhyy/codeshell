import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_TOOLS,
  HookRegistry,
  PermissionClassifier,
  ToolExecutor,
  ToolRegistry,
  type ToolContext,
} from "@cjhyy/code-shell-core";
import { CODING_TOOLS } from "../index.js";

const OUTDATED = "has changed since you last read or wrote it";

let cwd: string;
let calls = 0;

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "coding-known-files-")));
  save("a.txt", "one\ntwo\n");
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const save = (name: string, content: string) => writeFileSync(join(cwd, name), content);

/** Runs the tools of one session, and returns the error of each call or "ok". */
function session(sessionId: string) {
  const executor = new ToolExecutor(
    new ToolRegistry({ toolCatalog: [...BUILTIN_TOOLS, ...CODING_TOOLS] }),
    new PermissionClassifier([], "bypassPermissions"),
    new HookRegistry(),
  );
  executor.setContext({ cwd, sessionId } as ToolContext);
  return async (toolName: string, args: Record<string, unknown>) =>
    (await executor.executeSingle({ id: `call-${++calls}`, toolName, args })).error ?? "ok";
}

const patch = (...lines: string[]) => ({
  patch: `*** Begin Patch\n${lines.join("\n")}\n*** End Patch\n`,
});

test("a session can overwrite what it patched, but not what changed after that", async () => {
  const run = session("patches");
  save("b.txt", "other\n");
  await run("Read", { file_path: "a.txt" });
  await run("Read", { file_path: "b.txt" });

  const update = patch("*** Update File: a.txt", "-one", "+1");
  expect(await run("ApplyPatch", update)).toBe("ok");
  expect(await run("Write", { file_path: "a.txt", content: "1\n2\n" })).toBe("ok");

  const move = patch("*** Update File: a.txt", "*** Move to: b.txt", "-1", "+one");
  expect(await run("ApplyPatch", move)).toContain("already exists");
  expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("other\n");
  rmSync(join(cwd, "b.txt"));
  expect(await run("ApplyPatch", move)).toBe("ok");
  expect(await run("Write", { file_path: "b.txt", content: "one\n" })).toBe("ok");

  expect(await run("ApplyPatch", patch("*** Add File: c.txt", "+new"))).toBe("ok");
  save("c.txt", "theirs\n");
  expect(await run("Write", { file_path: "c.txt", content: "ours\n" })).toContain(OUTDATED);
  expect(readFileSync(join(cwd, "c.txt"), "utf8")).toBe("theirs\n");
});

test("a patch elsewhere in the file does not count as having seen a change", async () => {
  const run = session("elsewhere");
  await run("Read", { file_path: "a.txt" });
  save("a.txt", "one\nTWO\n");
  const update = patch("*** Update File: a.txt", "-one", "+1");
  expect(await run("ApplyPatch", update)).toBe("ok");

  expect(await run("Write", { file_path: "a.txt", content: "1\ntwo\n" })).toContain(OUTDATED);
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("1\nTWO\n");
});

test("a session can overwrite a notebook that it edited", async () => {
  const run = session("notebook");
  const cell = { action: "insert", file_path: "book.ipynb", source: "x" };
  save("book.ipynb", JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [] }));
  await run("Read", { file_path: "book.ipynb" });
  expect(await run("NotebookEdit", cell)).toBe("ok");

  expect(await run("Write", { file_path: "book.ipynb", content: "{}\n" })).toBe("ok");
  save("book.ipynb", '{ "cells": [] }\n');
  expect(await run("Write", { file_path: "book.ipynb", content: "{}\n" })).toContain(OUTDATED);
});

test("the executor reports a stale NotebookEdit as a failed edit", async () => {
  const run = session("stale-notebook");
  const file_path = "manual.ipynb";
  save(file_path, JSON.stringify({ cells: [{ source: "one", cell_type: "code" }] }));
  expect(await run("NotebookEdit", { file_path, action: "read" })).toBe("ok");
  const manual = JSON.stringify({ cells: [{ source: "other", cell_type: "code" }] });
  save(file_path, manual);
  expect(await run("NotebookEdit", { file_path, action: "delete", cell_index: 0 })).toMatch(
    /read.*again/i,
  );
  expect(readFileSync(join(cwd, file_path), "utf8")).toBe(manual);
});
