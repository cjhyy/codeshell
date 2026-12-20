import { test, expect } from "bun:test";
import { WorkbenchDirectory } from "./workbenchDirectory";
import { directoryRow } from "./test-utils/directory.fixture";

test("移除项目后归档从设置消失，重新挂载并授权后恢复可见，选择仍为空", () => {
  const view = new WorkbenchDirectory();
  const initial = [directoryRow("one"), directoryRow("two")];
  const archived = initial.map((row) => ({ ...row, archivedAt: 3 }));
  const other = directoryRow("three", "other");
  view.publish([...initial, other]);
  view.select("p", "two");
  view.publish([...archived, other]);
  expect(view.project("p").sessions.every((row) => row.archived)).toBe(true);
  expect(view.project("p").activeSessionId).toBeNull();
  view.publish([other]);
  expect(view.snapshot().p).toBeUndefined();
  expect(view.project("other").sessions).toHaveLength(1);
  const restarted = new WorkbenchDirectory();
  restarted.publish([other]);
  expect(restarted.snapshot().p).toBeUndefined();
  restarted.publish([...archived, other]);
  restarted.publish([...archived, other]);
  expect(restarted.project("p").sessions.map((s) => [s.id, s.archived])).toEqual([
    ["one", true],
    ["two", true],
  ]);
  expect(restarted.project("p").activeSessionId).toBeNull();
});
