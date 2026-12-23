import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { directoryRow } from "../test-utils/directory.fixture";
import { workbenchDirectory } from "../workbenchDirectory";
import { renderHook } from "../test-utils/renderHook";
import { useBucketOverrides } from "./useBucketOverrides";

let savedStorage: PropertyDescriptor | undefined;
const hooks: Array<{ unmount: () => Promise<void> }> = [];

beforeEach(() => {
  savedStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
});

afterEach(async () => {
  for (const hook of hooks.splice(0)) await hook.unmount();
  if (savedStorage) Object.defineProperty(globalThis, "localStorage", savedStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

test("目录中的模型权限变化会保留未发草稿，各窗口 Goal 开关独立，旧数据不读写", async () => {
  const old = JSON.stringify({ "p::s": "old-model" });
  localStorage.setItem("codeshell.overrides.model", old);
  const row = directoryRow("s");
  workbenchDirectory.publish([row]);
  const a = await renderHook(useBucketOverrides),
    b = await renderHook(useBucketOverrides);
  hooks.push(a, b);
  expect(a.result.current.modelOverrides["p::s"]).toBeUndefined();
  await act(async () => {
    a.result.current.setGoalOverrides({ "p::s": true });
    a.result.current.setModelOverrides({ "p::_none_": "draft" });
    workbenchDirectory.publish([
      {
        ...row,
        settings: { model: "new", permission: "acceptEdits" },
        effective: { model: "new", permission: "acceptEdits" },
      },
    ]);
  });
  expect(a.result.current.modelOverrides).toEqual({ "p::_none_": "draft", "p::s": "new" });
  expect(b.result.current.modelOverrides).toEqual({ "p::s": "new" });
  expect(b.result.current.permissionOverrides["p::s"]).toBe("accept_edits");
  expect(b.result.current.goalOverrides).toEqual({});
  await act(async () => workbenchDirectory.publish([]));
  expect(a.result.current.modelOverrides).toEqual({ "p::_none_": "draft" });
  expect(localStorage.getItem("codeshell.overrides.model")).toBe(old);
  workbenchDirectory.disconnect();
});

test("手机只收到 Host 已发布的工作会话权限，运行中的 Codex、撤权和重连都更新", async () => {
  const calls: unknown[] = [];
  const publish = async (rows: unknown) => {
    calls.push(rows);
    return true;
  };
  const row = {
    ...directoryRow("running"),
    source: { origin: "desktop", runtime: "codex" },
    runState: "running",
    effective: { permission: "bypassPermissions" },
  } as const;
  workbenchDirectory.publish(
    [
      row,
      { ...row, sessionId: "old", archivedAt: 3 },
      { ...row, sessionId: "unsupported", effective: { permission: "plan" } },
      { ...row, sessionId: "child", parentSessionId: "running" },
      { ...row, sessionId: "hidden", projectId: "denied" },
    ],
    "none",
    ["p"],
  );
  const hook = await renderHook(() => useBucketOverrides(publish));
  hooks.push(hook);
  expect(calls).toEqual([[{ sessionId: "running", mode: "bypassPermissions" }]]);
  await act(async () => {
    hook.result.current.setPermissionOverrides({ "p::running": "default" });
    workbenchDirectory.publish([{ ...row, title: "progress" }]);
  });
  expect(calls).toHaveLength(1);
  await act(async () => workbenchDirectory.disconnect());
  expect(calls.at(-1)).toEqual([]);
  await act(async () => workbenchDirectory.publish([row]));
  expect(calls.at(-1)).toEqual([{ sessionId: "running", mode: "bypassPermissions" }]);
  await act(async () =>
    workbenchDirectory.publish([{ ...row, effective: { permission: "acceptEdits" } }]),
  );
  expect(calls.at(-1)).toEqual([{ sessionId: "running", mode: "acceptEdits" }]);
  await act(async () => workbenchDirectory.publish([]));
  expect(calls.at(-1)).toEqual([]);
});
