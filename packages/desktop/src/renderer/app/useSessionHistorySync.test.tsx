import { workbenchDirectory as view } from "../workbenchDirectory";
import { directoryRow } from "../test-utils/directory.fixture";
import { directoryProject, seedDirectory } from "../test-utils/directory.fixture";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, type SetStateAction } from "react";
import { ensureMiniDom, renderHook } from "../test-utils/renderHook";
import {
  bucketKey,
  loadPanelState,
  NO_REPO_KEY,
  savePanelState,
  type SessionIndex,
  type SessionSummary,
} from "../transcripts";
import { mainChatReducer, type MainChatLocalMap } from "./mainChatLocal";
import { emptyPanelBucketState, type ComposerDraftsMap, type PanelBucketState } from "./appUtils";
import type { QueuedInputState } from "../queuedInput";
import { useSessionHistorySync } from "./useSessionHistorySync";

function stateCell<T>(value: T) {
  const cell = {
    value,
    set(action: SetStateAction<T>) {
      cell.value = typeof action === "function" ? (action as (value: T) => T)(cell.value) : action;
    },
  };
  return cell;
}

function session(id: string, engineSessionId?: string): SessionSummary {
  return { id, engineSessionId, title: `Old ${id}`, createdAt: 10, updatedAt: 20 };
}

const TARGET = "canonical-engine";
const A = bucketKey("project", "ui-a");
const B = bucketKey("project", "ui-b");
const C = bucketKey(null, "ui-c");
const KEEP = bucketKey("project", TARGET);

describe("session history successful mutation synchronization", () => {
  let hook: Awaited<ReturnType<typeof renderHook<ReturnType<typeof useSessionHistorySync>>>> | null;
  let params: Parameters<typeof useSessionHistorySync>[0];
  let storageBefore: PropertyDescriptor | undefined;
  let bridgeBefore: PropertyDescriptor | undefined;
  let indices: ReturnType<typeof stateCell<Record<string, SessionIndex>>>;
  let panels: ReturnType<typeof stateCell<Record<string, PanelBucketState>>>;
  let queued: ReturnType<typeof stateCell<QueuedInputState>>;
  let drafts: ReturnType<typeof stateCell<ComposerDraftsMap>>;
  let unread: ReturnType<typeof stateCell<Set<string>>>;
  let mainChat: MainChatLocalMap;
  let busy: Set<string>;
  let activity: string[];
  let ipcCalls: string[];

  beforeEach(() => {
    ensureMiniDom();
    hook = null;
    storageBefore = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    bridgeBefore = Object.getOwnPropertyDescriptor(window, "codeshell");
    const storage = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    });
    ipcCalls = [];
    Object.defineProperty(window, "codeshell", {
      configurable: true,
      value: {
        log: () => {},
        renameSession: () => ipcCalls.push("rename"),
        deleteSession: () => ipcCalls.push("delete"),
      },
    });
    indices = stateCell<Record<string, SessionIndex>>({
      project: {
        sessions: [
          session("ui-a", TARGET),
          session("ui-b", TARGET),
          session(TARGET, "other-engine"),
        ],
        activeSessionId: "ui-a",
      },
      [NO_REPO_KEY]: { sessions: [session("ui-c", TARGET)], activeSessionId: "ui-c" },
    });
    for (const [key, index] of Object.entries(indices.value))
      seedDirectory(key === NO_REPO_KEY ? null : key, index);
    panels = stateCell<Record<string, PanelBucketState>>({});
    queued = stateCell<QueuedInputState>({});
    drafts = stateCell<ComposerDraftsMap>({});
    mainChat = {};
    activity = [];
    busy = new Set([A, B, C, KEEP]);
    unread = stateCell(new Set([A, B, C, KEEP]));
    for (const [, , bucket] of [
      ["project", "ui-a", A],
      ["project", "ui-b", B],
      [null, "ui-c", C],
      ["project", TARGET, KEEP],
    ] as const) {
      panels.value[bucket] = { ...emptyPanelBucketState(), open: true };
      queued.value[bucket] = [{ id: bucket, text: "queued", clientMessageId: bucket }];
      drafts.value[bucket] = { text: `draft ${bucket}`, attachments: [] };
      mainChat[bucket] = { messages: [], activeGoal: null };
      savePanelState(bucket, { open: true, tabs: [], activeId: null });
    }
    params = {
      untitledTitle: "未命名会话",
      sessionIndicesRef: { current: indices.value },
      activeBucketRef: { current: A },
      setPanelByBucket: panels.set,
      mainChatRef: { current: mainChat },
      dispatchMain: (action) => {
        activity.push(`${action.type}:${action.bucket}`);
        mainChat = mainChatReducer(mainChat, action);
      },
      engineToBucketRef: {
        current: new Map([
          [TARGET, A],
          ["alias-route", B],
          ["other-engine", KEEP],
        ]),
      },
      runningBucketRef: { current: A },
      setBusyForKey: (bucket, value) => {
        if (value) busy.add(bucket);
        else busy.delete(bucket);
      },
      setUnreadBuckets: unread.set,
      setQueuedInputs: queued.set,
      setComposerDrafts: drafts.set,
    };
  });

  afterEach(async () => {
    await hook?.unmount();
    if (storageBefore) Object.defineProperty(globalThis, "localStorage", storageBefore);
    else Reflect.deleteProperty(globalThis, "localStorage");
    if (bridgeBefore) Object.defineProperty(window, "codeshell", bridgeBefore);
    else Reflect.deleteProperty(window, "codeshell");
  });

  const mount = async () => {
    hook = await renderHook(() => useSessionHistorySync(params));
  };

  test("directory rename and title reset apply to the exact session without an extra IPC", async () => {
    await mount();
    const a = directoryRow(TARGET, "project");
    const other = directoryRow("other", "project");
    view.disconnect();
    view.publish([{ ...a, title: "Host name", titleSource: "custom" }, other]);
    expect(directoryProject("project").sessions.map((s) => s.title)).toEqual([
      "Host name",
      "other",
    ]);
    expect(directoryProject("project").sessions[0].titleManual).toBe(true);
    view.publish([a, other]);
    expect(directoryProject("project").sessions[0].titleManual).toBeUndefined();
    expect(ipcCalls).toEqual([]);
  });
  test("deleting the active engine clears all aliases and their state without touching another engine", async () => {
    await mount();
    await act(async () => hook!.result.current.onSessionDeleted(TARGET));
    expect(params.sessionIndicesRef.current.project.sessions.map((row) => row.id)).toEqual([
      TARGET,
    ]);
    expect(params.sessionIndicesRef.current.project.activeSessionId).toBeNull();
    expect(params.sessionIndicesRef.current[NO_REPO_KEY]).toEqual({
      sessions: [],
      activeSessionId: null,
    });
    expect(params.activeBucketRef.current).toBe(bucketKey("project", null));
    expect(directoryProject("project")).toEqual(params.sessionIndicesRef.current.project);
    expect(loadPanelState(A).open).toBe(false);
    expect(loadPanelState(KEEP).open).toBe(true);
    expect(Object.keys(panels.value)).toEqual([KEEP]);
    expect(Object.keys(queued.value)).toEqual([KEEP]);
    expect(Object.keys(drafts.value)).toEqual([KEEP]);
    expect([...unread.value]).toEqual([KEEP]);
    expect([...busy]).toEqual([KEEP]);
    expect(params.runningBucketRef.current).toBeNull();
    expect([...params.engineToBucketRef.current]).toEqual([["other-engine", KEEP]]);
    expect(Object.keys(mainChat)).toEqual([KEEP]);
    expect(params.mainChatRef.current).toEqual(mainChat);
    for (const bucket of [A, B, C]) expect(activity).toContain(`forget:${bucket}`);
    expect(activity).not.toContain(`forget:${KEEP}`);
    expect(ipcCalls).toEqual([]);
  });

  test("deleting background aliases preserves the active and running unrelated conversation", async () => {
    indices.value.project.activeSessionId = TARGET;
    seedDirectory("project", indices.value.project);
    params.activeBucketRef.current = KEEP;
    params.runningBucketRef.current = KEEP;
    await mount();
    await act(async () => hook!.result.current.onSessionDeleted(TARGET));
    expect(indices.value.project.activeSessionId).toBe(TARGET);
    expect(params.activeBucketRef.current).toBe(KEEP);
    expect(params.runningBucketRef.current).toBe(KEEP);
    expect(busy.has(KEEP)).toBe(true);
  });

  test("an unbound local UI id remains a valid canonical match", async () => {
    const local = session("unbound");
    indices.value.project.sessions.push(local);
    seedDirectory("project", indices.value.project);
    await mount();
    await act(async () => hook!.result.current.onSessionDeleted("unbound"));
    expect(directoryProject("project").sessions.some((row) => row.id === "unbound")).toBe(false);
    expect(indices.value.project.activeSessionId).toBe("ui-a");
    expect(params.activeBucketRef.current).toBe(A);
  });

  test("an unloaded session does not change any loaded state or issue another IPC", async () => {
    await mount();
    const before = indices.value;
    const panelsBefore = panels.value;
    await act(async () => {
      hook!.result.current.onSessionDeleted("not-loaded");
    });
    expect(indices.value).toBe(before);
    expect(panels.value).toBe(panelsBefore);
    expect(activity).toEqual([]);
    expect(params.activeBucketRef.current).toBe(A);
    expect(params.runningBucketRef.current).toBe(A);
    expect(ipcCalls).toEqual([]);
  });
});
