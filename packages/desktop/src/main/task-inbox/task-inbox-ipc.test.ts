import { setTestHome } from "../../../../../tests/helpers/test-home.js";
import { describe, expect, test } from "bun:test";
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron";
import {
  parseTaskInboxAction,
  parseTaskInboxListQuery,
  registerTaskInboxIpc,
  type TaskInboxIpcService,
} from "./task-inbox-ipc.js";
import type { TaskInboxSnapshot } from "./task-inbox-types.js";
import { taskInboxEnabled } from "./task-host-reads.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function setup(focus?: Parameters<typeof registerTaskInboxIpc>[6], enabled?: () => boolean) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const sent: unknown[] = [];
  const sender = {
    id: 42,
    mainFrame: {},
    isDestroyed: () => false,
    send: (...args: unknown[]) => sent.push(args),
  };
  let destroyed = false;
  const window = { webContents: sender, isDestroyed: () => destroyed } as unknown as BrowserWindow;
  const event = { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent;
  let listener: ((snapshot: TaskInboxSnapshot) => void) | undefined;
  let reconciles = 0;
  let current: TaskInboxSnapshot = { version: 1, records: [], errors: [] };
  const actions: unknown[] = [];
  const service: TaskInboxIpcService = {
    applyIntent: async () => ({ status: "ok" }),
    list: () => ({ version: 1, records: [], errors: [] }),
    get: () => undefined,
    reconcile: async () => {
      reconciles++;
      return structuredClone(current);
    },
    subscribe: (next) => {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
    act: async (...args) => {
      actions.push(args);
      return { status: "ok" };
    },
  };
  const ipc = {
    handle: (channel: string, handler: any) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  } as unknown as IpcMain;
  const dispose = registerTaskInboxIpc(
    ipc,
    () => [window],
    service,
    enabled,
    undefined,
    undefined,
    focus,
  );
  return {
    handlers,
    event,
    sent,
    actions,
    dispose,
    reconciles: () => reconciles,
    destroy: () => {
      destroyed = true;
    },
    changed: () => listener?.({ version: 2, records: [], errors: [] }),
    subscribed: () => !!listener,
    setSnapshot: (snapshot: TaskInboxSnapshot) => {
      current = snapshot;
    },
  };
}

describe("task inbox private IPC", () => {
  test("Focus requests and ordinary intents share the authenticated task inbox entry point", async () => {
    const asked: unknown[] = [];
    const state = setup({
      actions: {
        read: async (input) => {
          asked.push(input);
          return { items: [] };
        },
      },
    });
    const handle = state.handlers.get("taskInbox:intent")!;
    const request = { type: "focus", operation: "read", input: { view: "overview" } };
    expect([...state.handlers.keys()].some((name) => name.startsWith("taskInbox:focus"))).toBe(false);
    expect(() => handle({ ...state.event, senderFrame: {} }, request)).toThrow(
      "application window",
    );
    expect(() => handle(state.event, { ...request, operation: "constructor" })).toThrow(
      "Focus operation is unavailable",
    );
    expect(() => handle(state.event, { ...request, owner: 7 })).toThrow(
      "Invalid Focus task inbox request",
    );
    expect(() => handle(state.event, request, "extra")).toThrow("Invalid task inbox arguments");
    expect(asked).toEqual([]);
    expect(await handle(state.event, request)).toEqual({ items: [] });
    expect(asked).toEqual([{ view: "overview" }]);
    expect(await handle(state.event, { type: "clear" })).toEqual({ status: "ok" });
    state.dispose();
  });

  test("only the workbench's four Focus operations are left, and none needs the task inbox", async () => {
    let inbox = false;
    const state = setup(
      {
        actions: {
          read: async () => ({ items: [] }),
          edit: async () => ({ status: "saved" }),
          organize: async () => ({ state: "idle" }),
          week: async () => ({ state: "idle" }),
        },
      },
      () => inbox,
    );
    const handle = state.handlers.get("taskInbox:intent")!;
    const focus = (operation: string, input?: unknown) => ({ type: "focus", operation, input });
    expect(await handle(state.event, focus("read", { view: "overview" }))).toEqual({ items: [] });
    expect(await handle(state.event, focus("edit", {}))).toEqual({ status: "saved" });
    expect(await handle(state.event, focus("organize", "status"))).toEqual({ state: "idle" });
    expect(await handle(state.event, focus("week", "status"))).toEqual({ state: "idle" });
    // The old Focus page's operations are gone, with the inbox off and on.
    const old = ["view", "summary", "usage", "source", "sources", "items", "toString"];
    for (const operation of old)
      expect(() => handle(state.event, focus(operation))).toThrow("Focus operation is unavailable");
    // Everything that is not Focus still needs the inbox.
    expect(() => handle(state.event, { type: "clear" })).toThrow("Task inbox is disabled");
    expect(() => state.handlers.get("taskInbox:list")!(state.event)).toThrow(
      "Task inbox is disabled",
    );
    inbox = true;
    for (const operation of old)
      expect(() => handle(state.event, focus(operation))).toThrow("Focus operation is unavailable");
    expect(await handle(state.event, { type: "clear" })).toEqual({ status: "ok" });
    state.dispose();
  });

  test("without the workbench's operations every Focus request is unavailable", () => {
    const state = setup();
    const handle = state.handlers.get("taskInbox:intent")!;
    expect(() => handle(state.event, { type: "focus", operation: "read" })).toThrow(
      "Focus operation is unavailable",
    );
    state.dispose();
  });

  test("rejects guests, unknown senders and closed windows before reconciling", () => {
    const state = setup();
    const list = state.handlers.get("taskInbox:list")!;
    expect(() => list({ ...state.event, senderFrame: {} })).toThrow("application window");
    expect(() => list({ ...state.event, sender: {} })).toThrow("application window");
    state.destroy();
    expect(() => list(state.event)).toThrow("application window");
    expect(state.reconciles()).toBe(0);
    state.changed();
    expect(state.sent).toHaveLength(0);
  });

  test("reconnect reads reconcile first and events disclose only the version", async () => {
    const state = setup();
    expect(await state.handlers.get("taskInbox:list")!(state.event, { limit: 100 })).toEqual({
      version: 1,
      records: [],
      errors: [],
    });
    expect(state.reconciles()).toBe(1);
    expect(state.handlers.get("taskInbox:get")!(state.event, "session:s1")).toBeNull();
    state.changed();
    expect(state.sent).toEqual([["taskInbox:changed", 2]]);
    state.dispose();
    expect(state.handlers.size).toBe(0);
    expect(state.subscribed()).toBe(false);
  });

  test("only task key, revision, action and authenticated caller reach the router", async () => {
    const state = setup();
    const request = { taskKey: "session:s1", action: "cancel", expectedRevision: "r1" };
    await state.handlers.get("taskInbox:act")!(state.event, request);
    expect(state.actions).toEqual([
      [request, { webContentsId: 42, assertCurrent: expect.any(Function) }],
    ]);
    for (const extra of [{ sessionId: "victim" }, { cwd: "/tmp" }, { command: "sh" }]) {
      expect(() =>
        state.handlers.get("taskInbox:act")!(state.event, { ...request, ...extra }),
      ).toThrow();
    }
    expect(state.actions).toHaveLength(1);
  });
});

test("cursor pages remain on one snapshot while authority updates continuously", async () => {
  const state = setup();
  const records = Array.from({ length: 405 }, (_, i) => ({
    schemaVersion: 1 as const,
    taskKey: `session:s${i}`,
    source: "session" as const,
    sourceId: `s${i}`,
    title: `Task ${i}`,
    status: "running" as const,
    capabilities: ["open" as const],
    artifacts: [],
    createdAt: 1,
    updatedAt: i + 1,
    sourceRevision: `r${i}`,
  }));
  state.setSnapshot({ version: 1, records, errors: [] });
  const list = state.handlers.get("taskInbox:list")!;
  const first = await list(state.event, { limit: 200 });
  state.setSnapshot({ version: 2, records: [], errors: [] });
  const second = await list(state.event, { limit: 200, cursor: first.nextCursor });
  state.setSnapshot({ version: 3, records: [], errors: [] });
  const third = await list(state.event, { limit: 200, cursor: second.nextCursor });
  expect([first.version, second.version, third.version]).toEqual([1, 1, 1]);
  expect(
    new Set([...first.records, ...second.records, ...third.records].map((record) => record.taskKey))
      .size,
  ).toBe(405);
  expect(state.reconciles()).toBe(1);
  expect(await list(state.event)).toEqual({ version: 3, records: [], errors: [] });
  await expect(list(state.event, { cursor: first.nextCursor })).rejects.toThrow("expired");
});

test("the first screen returns each group's background head, counts and projects", async () => {
  const state = setup();
  const record = (i: number, patch: Record<string, unknown> = {}) => ({
    schemaVersion: 1 as const,
    taskKey: `background-job:j${i}`,
    source: "background-job" as const,
    sourceId: `j${i}`,
    title: `Job ${i}`,
    status: "running" as const,
    capabilities: ["open" as const],
    artifacts: [],
    createdAt: 1,
    updatedAt: i + 1,
    sourceRevision: `r${i}`,
    projectId: `p${i % 3}`,
    ...patch,
  });
  const records = [
    ...Array.from({ length: 7 }, (_, i) => record(i)),
    ...Array.from({ length: 4 }, (_, i) => record(100 + i, { status: "failed" })),
    // An ordinary conversation is navigation, not background work.
    record(200, { taskKey: "session:plain", source: "session", status: "waiting" }),
  ];
  state.setSnapshot({ version: 4, records, errors: [] });
  const list = state.handlers.get("taskInbox:list")!;
  const head = await list(state.event, { groupHead: 2 });
  expect(head.version).toBe(4);
  expect(head.nextCursor).toBeUndefined();
  expect(head.groupCounts).toEqual({ waiting: 0, running: 7, failed: 4, interrupted: 0, done: 0 });
  expect(head.records.map((r: { sourceId: string }) => r.sourceId)).toEqual([
    "j6",
    "j5",
    "j103",
    "j102",
  ]);
  expect(head.projects).toEqual(["p0", "p1", "p2"]);
  // A second window on the same committed version reuses the shared view;
  // the complete list still pages with its own cursor.
  const all = await list(state.event, { limit: 5 });
  expect(all.records).toHaveLength(5);
  expect((await list(state.event, { limit: 200, cursor: all.nextCursor })).records).toHaveLength(7);
  state.setSnapshot({ version: 5, records: [record(9, { status: "done" })], errors: [] });
  expect((await list(state.event, { groupHead: 2 })).groupCounts).toEqual({
    waiting: 0,
    running: 0,
    failed: 0,
    interrupted: 0,
    done: 1,
  });
  // A restored Host database can reuse the version number for other rows.
  state.setSnapshot({ version: 5, records: [record(9, { status: "waiting" })], errors: [] });
  expect((await list(state.event, { groupHead: 2 })).groupCounts).toEqual({
    waiting: 1,
    running: 0,
    failed: 0,
    interrupted: 0,
    done: 0,
  });
  expect(() => parseTaskInboxListQuery({ groupHead: 2, cursor: "page:x:1" })).toThrow();
  expect(() => parseTaskInboxListQuery({ groupHead: 0 })).toThrow();
});

test("query and action validation bound input and reject undeclared fields", () => {
  for (const input of [
    null,
    [],
    { source: "unknown" },
    { status: "completed" },
    { limit: 201 },
    { limit: 1.5 },
    { cursor: "\0" },
    { projectId: {} },
    { search: "a".repeat(513) },
    { cwd: "/tmp" },
  ]) {
    expect(() => parseTaskInboxListQuery(input)).toThrow();
  }
  expect(
    parseTaskInboxListQuery({ status: "waiting", source: "session", search: "", limit: 200 }),
  ).toEqual({ status: "waiting", source: "session", search: "", limit: 200 });
  for (const input of [
    {},
    { taskKey: "s", action: "delete", expectedRevision: "1" },
    { taskKey: "s", action: "cancel", expectedRevision: "" },
  ]) {
    expect(() => parseTaskInboxAction(input)).toThrow();
  }
});

test("the task switch follows user settings edits through its cached answer", () => {
  const home = mkdtempSync(join(tmpdir(), "task-switch-"));
  const restoreHome = setTestHome(home);
  try {
    expect(taskInboxEnabled()).toBe(true);
    mkdirSync(join(home, ".code-shell"));
    const settings = join(home, ".code-shell", "settings.json");
    writeFileSync(settings, JSON.stringify({ featureFlags: { taskInboxV1: false } }));
    expect(taskInboxEnabled()).toBe(false);
    expect(taskInboxEnabled()).toBe(false);
    writeFileSync(settings, JSON.stringify({ featureFlags: { taskInboxV1: true } }));
    expect(taskInboxEnabled()).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
    restoreHome();
  }
});
