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
