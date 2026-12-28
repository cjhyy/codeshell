import { afterEach, beforeEach, expect, test } from "bun:test";
import type { OpenPathResult } from "../../shared/open-path";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { openFileTarget, openInEditor } from "./openWith";

let result: OpenPathResult;
let asked: unknown[][];
let shown: unknown[];
let bridge: typeof window.codeshell;
const onOpenFile = (event: Event) => void shown.push((event as CustomEvent).detail);

beforeEach(() => {
  ensureMiniDom();
  asked = [];
  shown = [];
  bridge = window.codeshell;
  window.codeshell = {
    openPath: async (...args: unknown[]) => {
      asked.push(args);
      return result;
    },
    openInEditor: async () => {
      throw new Error("no editor found");
    },
  } as unknown as typeof window.codeshell;
  window.addEventListener("codeshell:open-file", onOpenFile);
});
afterEach(() => {
  window.removeEventListener("codeshell:open-file", onOpenFile);
  window.codeshell = bridge;
});

test("without an editor a source file is shown in the Files panel, not started", async () => {
  const target = { path: "src/run.sh", cwd: "/repo", line: 3 };
  result = "in-app";
  await openInEditor(target);
  expect(asked).toEqual([["src/run.sh", "/repo", { inApp: true }]]);
  expect(shown).toEqual([target]);

  result = "opened";
  await openInEditor({ path: "README.md", cwd: "/repo" });
  expect(shown).toHaveLength(1);
});

test("a ⌘-click hands one confirmed file to Main and shows nothing itself", async () => {
  result = "revealed";
  openFileTarget(
    { metaKey: true, ctrlKey: false, preventDefault() {} },
    { path: "bin/setup", cwd: "/repo", line: 2, absolutePath: "/repo/bin/setup" },
  );
  await flushMicrotasks();
  expect(asked).toEqual([["/repo/bin/setup:2", undefined, { requireFile: true }]]);
  expect(shown).toEqual([]);
});
