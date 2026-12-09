import { expect, test } from "bun:test";
import { createTaskInboxApi } from "./task-inbox-api";

test("task inbox bridge forwards only typed messages and cleans up event subscription", async () => {
  const calls: unknown[][] = [];
  const listeners = new Map<string, (...args: any[]) => void>();
  const ipc = {
    invoke: async (...args: unknown[]) => {
      calls.push(args);
      return null;
    },
    on: (event: string, listener: (...args: any[]) => void) => {
      listeners.set(event, listener);
      return ipc;
    },
    removeListener: (event: string, listener: (...args: any[]) => void) => {
      if (listeners.get(event) === listener) listeners.delete(event);
      return ipc;
    },
  };
  const api = createTaskInboxApi(ipc as any);
  await api.list({ source: "session", limit: 200 });
  await api.get("session:one");
  await api.act({ taskKey: "session:one", action: "cancel", expectedRevision: "r1" });
  const intent = { type: "hide" as const, taskKey: "session:one", expectedRevision: "r1" };
  const routed = createTaskInboxApi(ipc as any, {
    get: async () => null,
    list: (query, fallback) => fallback(query),
  });
  await routed.get("session:one");
  await routed.list({ visibility: "hidden" });
  await routed.intent(intent);
  const item = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  await api.focusView!(item, true);
  await api.focusSummary!(item, false);
  await api.focusUsage!(30);
  await api.focusSource!("session:one");
  await api.focusSources!({ limit: 10 });
  await api.focus!({ type: "list" });
  await api.focusRead!({ view: "overview" });
  await api.focusEdit!({ op: "create", title: "0.12 发版" });
  await api.focusOrganize!("start");
  expect(calls).toEqual([
    ["taskInbox:list", { source: "session", limit: 200 }],
    ["taskInbox:get", "session:one"],
    ["taskInbox:act", { taskKey: "session:one", action: "cancel", expectedRevision: "r1" }],
    ["taskInbox:list", { visibility: "hidden" }],
    ["taskInbox:intent", intent],
    ["taskInbox:intent", { type: "focus", operation: "view", input: { id: item, visible: true } }],
    ["taskInbox:intent", { type: "focus", operation: "summary", input: { id: item, automatic: false } }],
    ["taskInbox:intent", { type: "focus", operation: "usage", input: 30 }],
    ["taskInbox:intent", { type: "focus", operation: "source", input: "session:one" }],
    ["taskInbox:intent", { type: "focus", operation: "sources", input: { limit: 10 } }],
    ["taskInbox:intent", { type: "focus", operation: "items", input: { type: "list" } }],
    ["taskInbox:intent", { type: "focus", operation: "read", input: { view: "overview" } }],
    [
      "taskInbox:intent",
      { type: "focus", operation: "edit", input: { op: "create", title: "0.12 发版" } },
    ],
    ["taskInbox:intent", { type: "focus", operation: "organize", input: "start" }],
  ]);
  const versions: number[] = [];
  const off = api.onChanged((version) => versions.push(version));
  const emit = listeners.get("taskInbox:changed")!;
  emit({}, -1);
  emit({}, "5");
  emit({}, 2.2);
  emit({}, 5);
  expect(versions).toEqual([5]);
  off();
  expect(listeners.size).toBe(0);
});
