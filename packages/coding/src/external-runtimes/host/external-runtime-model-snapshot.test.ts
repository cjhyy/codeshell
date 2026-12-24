import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileRuntimeModelSnapshots } from "./external-runtime-model-snapshot.js";

const models = [
  { model: "future", displayName: "Future", isDefault: true, supportsImages: false },
  { model: "plain", displayName: "Plain", isDefault: false },
];
let root: string;
let path: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codeshell-model-snapshot-"));
  path = join(root, "cache", "models.json");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("a saved catalog survives a restart and leaves no temporary file", () => {
  fileRuntimeModelSnapshots(path).write("codex", models);
  const restarted = fileRuntimeModelSnapshots(path);
  expect(restarted.read("codex")).toEqual(models);
  expect(restarted.read("claude-code")).toBeUndefined();
  expect(readdirSync(dirname(path))).toEqual(["models.json"]);
});

test("a missing, damaged or malformed file gives no catalog", () => {
  expect(fileRuntimeModelSnapshots(path).read("codex")).toBeUndefined();
  fileRuntimeModelSnapshots(path).write("codex", models);
  for (const text of ["{", "[]", "null", '{"codex":[{"model":1}]}', '{"codex":{}}']) {
    writeFileSync(path, text);
    expect(fileRuntimeModelSnapshots(path).read("codex")).toBeUndefined();
  }
});

test("an unwritable location does not fail discovery", () => {
  writeFileSync(join(root, "cache"), "a file, not a directory");
  const snapshots = fileRuntimeModelSnapshots(path);
  snapshots.write("codex", models);
  expect(snapshots.read("codex")).toEqual(models);
});
