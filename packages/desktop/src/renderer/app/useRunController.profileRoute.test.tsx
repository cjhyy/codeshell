import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, useRef } from "react";
import type { RendererConfigurationTarget } from "../../preload/types";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { INITIAL_STATE } from "../types";
import {
  bucketKey,
  createSession,
  loadSessionIndex,
  NO_REPO_KEY,
  saveSessionIndex,
  type SessionIndex,
} from "../transcripts";
import { transcriptsReducer } from "../transcriptsReducer";
import { sessionProfileChoice, type SessionProfileChoice } from "../sessionProfileChoice";
import { parsePanelBucket } from "./appUtils";
import { draftExecutionRoute } from "./draftExecutionRoute";
import { noteDesktopModelChoice, type WorkbenchModelRoute } from "./useSessionModelReconcile";
import {
  profileRoutingForBucket,
  useSessionWorkspaceProfiles,
  type SessionProfileRouting,
} from "./useSessionWorkspaceProfiles";
import { useRunController } from "./useRunController";

/*
 * Synthetic first-run sends through the same route composition App uses:
 * workspace profile state → draftExecutionRoute → useRunController. Every
 * bridge call is a local fixture; `run` records what would have been sent.
 */

const KEYS = ["native-default", "native-profile", "native-manual"];
const LOADING_TEXT = "fixture: reading profiles";
const FAILED_TEXT = "fixture: profiles failed";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const writer = {
  name: "writer",
  label: "Writer",
  active: true,
  runtime: { id: "native", model: "native-profile" },
};

let runs: Array<{ text: string; model: unknown }>;
let toasts: Array<{ message: string }>;
let listProfiles: (target: RendererConfigurationTarget) => Promise<unknown[]>;
let cleanup: (() => Promise<void>) | undefined;
let originalStorage: PropertyDescriptor | undefined;
let originalBridge: PropertyDescriptor | undefined;
let sequence = 0;

beforeEach(() => {
  ensureMiniDom();
  sequence += 1;
  runs = [];
  toasts = [];
  originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  originalBridge = Object.getOwnPropertyDescriptor(window, "codeshell");
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });
  const noop = () => {};
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: {
      log: noop,
      registerBrowserSessionBucket: noop,
      cancel: async () => {},
      listProfiles: (target: RendererConfigurationTarget) => listProfiles(target),
      run: (text: string, opts: { model?: unknown }) => {
        runs.push({ text, model: opts.model });
        return new Promise(() => {});
      },
    },
  });
});

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
  if (originalBridge) Object.defineProperty(window, "codeshell", originalBridge);
  else Reflect.deleteProperty(window, "codeshell");
});

interface View {
  activeSessionId: string | null;
  target: RendererConfigurationTarget;
}

/** Mirrors App's not-yet-run route for one visible conversation. */
async function mount(options: {
  sessions: SessionIndex["sessions"];
  view: View;
  overrides?: Record<string, string>;
}) {
  const index: SessionIndex = {
    sessions: options.sessions,
    activeSessionId: options.view.activeSessionId,
  };
  saveSessionIndex(null, index);
  const sessionIndices = { [NO_REPO_KEY]: index };
  const overrides = options.overrides ?? {};
  let view = options.view;
  /** The latest render's view; tests replace it to model a later render. */
  const latest: { current: { activeBucket: string; routing: SessionProfileRouting } | null } = {
    current: null,
  };
  const route = (bucket: string): WorkbenchModelRoute => {
    const { sessionId } = parsePanelBucket(bucket);
    // App reads the stored index when its state has not caught up yet.
    const summary = sessionId
      ? loadSessionIndex(null).sessions.find((row) => row.id === sessionId)
      : undefined;
    if (!sessionId || (summary?.pendingFirstRun && !summary.engineSessionId))
      return draftExecutionRoute({
        bucket,
        override: overrides[bucket],
        fallback: overrides[bucket] || "native-default",
        choice: sessionProfileChoice(summary),
        profiles: profileRoutingForBucket(
          latest.current!.routing,
          bucket,
          latest.current!.activeBucket,
        ),
        availableKeys: KEYS,
        messages: { loading: LOADING_TEXT, failed: FAILED_TEXT },
      });
    return { key: overrides[bucket] ?? "native-default" };
  };
  const noop = () => {};
  const transcriptsRef = { current: {} as Parameters<typeof transcriptsReducer>[0] };
  const hook = await renderHook(() => {
    const profiles = useSessionWorkspaceProfiles({
      configurationAvailable: true,
      configurationTarget: view.target,
      refreshKey: "chat",
    });
    const activeBucket = bucketKey(null, view.activeSessionId);
    latest.current = { activeBucket, routing: profiles.routing };
    const routeRef = useRef(route);
    routeRef.current = route;
    const controller = useRunController({
      shell: {
        t: ((key: string) => key) as any,
        lang: "en",
        toast: (value) => toasts.push(value as { message: string }),
        setView: noop,
      },
      session: {
        activeProjectId: null,
        activeSessionId: view.activeSessionId,
        activeBucket,
        projects: [],
        sessionIndices,
        setSessionIndices: noop,
        ensureActiveSession: (projectId) => createSession(projectId).sessionId,
      },
      preferences: {
        permissionOverrides: {},
        setPermissionOverrides: noop,
        defaultPermissionMode: null,
        goalOverrides: {},
        setGoalOverrides: noop,
        modelOverrides: overrides,
        setModelOverrides: noop,
        quickChatDefaultModelKey: null,
        workbenchModelRoute: (bucket) => routeRef.current(bucket),
        externalHandoffPending: false,
      },
      runtime: {
        setBusyForKey: noop,
        runningBucketRef: { current: null },
        engineToBucketRef: { current: new Map() },
        noRepoCwdRef: { current: "/tmp/fixture-no-repo" },
        quickChatSessionsRef: { current: {} },
        queuedInputs: {},
        setQueuedInputs: noop,
        busy: false,
        busyKeys: new Set(),
        relayingBuckets: new Set(),
        setRelayingBuckets: noop,
        steeredIdsRef: { current: new Set() },
        injectedSteerIdsRef: { current: new Set() },
        downgradeRunQueueRef: { current: Promise.resolve() } as any,
        queuedSeqRef: { current: 0 },
        busySinceRef: { current: new Map() },
        compactingBucketsRef: { current: new Set() },
        setCompactingBuckets: noop,
      },
      transcript: {
        transcriptsRef,
        dispatch: (action) => {
          transcriptsRef.current = transcriptsReducer(transcriptsRef.current, action);
        },
        state: INITIAL_STATE,
      },
      approvals: {
        approval: null,
        approvalQueue: [],
        setApprovalQueue: noop,
        setApproval: noop,
        approvalBucketsRef: { current: new Map() },
      },
    });
    return { profiles, controller };
  });
  cleanup = hook.unmount;
  // A launched run never settles here; only whether and how it started matters.
  const send = async (text: string) => {
    await act(async () => {
      void hook.result.current.controller.send(text);
      await flushMicrotasks();
    });
  };
  const switchView = async (next: View) => {
    view = next;
    await hook.rerender();
  };
  return { hook, send, latest, switchView };
}

function pendingSession(id: string, choice?: SessionProfileChoice) {
  return {
    id,
    title: id,
    createdAt: 1,
    updatedAt: 1,
    pendingFirstRun: true,
    ...(choice ? { profileChoice: choice } : {}),
  };
}

for (const [label, choice] of [
  ["inherit", { kind: "inherit" }],
  ["named", { kind: "profile", name: "writer" }],
] as const) {
  test(`pendingFirstRun (${label}): a slow list holds the send, then sends once with the profile model`, async () => {
    const list = deferred<unknown[]>();
    listProfiles = () => list.promise;
    const id = `pending-${label}-${sequence}`;
    const { send } = await mount({
      sessions: [pendingSession(id, choice)],
      view: { activeSessionId: id, target: { sessionId: id } },
    });
    await send("hello");
    expect(runs).toEqual([]);
    expect(toasts.map((toast) => toast.message)).toEqual([LOADING_TEXT]);

    await act(async () => {
      list.resolve([writer]);
      await flushMicrotasks();
    });
    await send("hello");
    expect(runs).toEqual([{ text: "hello", model: "native-profile" }]);
  });
}

test("pendingFirstRun: a failed list never sends the project default; retry recovers", async () => {
  const retried = deferred<unknown[]>();
  let calls = 0;
  listProfiles = () =>
    ++calls === 1 ? Promise.reject(new Error("fixture list failure")) : retried.promise;
  const id = `failed-${sequence}`;
  const { send, hook } = await mount({
    sessions: [pendingSession(id)],
    view: { activeSessionId: id, target: { sessionId: id } },
  });
  await send("hello");
  expect(runs).toEqual([]);
  expect(toasts.map((toast) => toast.message)).toEqual([FAILED_TEXT]);

  await act(async () => {
    hook.result.current.profiles.retry();
    await flushMicrotasks();
  });
  await send("hello");
  expect(runs).toEqual([]);
  await act(async () => {
    retried.resolve([writer]);
    await flushMicrotasks();
  });
  await send("hello");
  expect(calls).toBe(2);
  expect(runs).toEqual([{ text: "hello", model: "native-profile" }]);
});

test("a loaded list without a preference sends the project default", async () => {
  listProfiles = async () => [{ ...writer, runtime: undefined }];
  const id = `plain-${sequence}`;
  const { send } = await mount({
    sessions: [pendingSession(id)],
    view: { activeSessionId: id, target: { sessionId: id } },
  });
  await send("hello");
  expect(runs).toEqual([{ text: "hello", model: "native-default" }]);
});

test("while loading, a user-picked model and an explicit none send at once", async () => {
  listProfiles = () => new Promise(() => {});
  const manual = `manual-${sequence}`;
  const none = `none-${sequence}`;
  const manualBucket = bucketKey(null, manual);
  noteDesktopModelChoice(manualBucket, "native-manual");
  const first = await mount({
    sessions: [pendingSession(manual), pendingSession(none, { kind: "none" })],
    view: { activeSessionId: manual, target: { sessionId: manual } },
    overrides: { [manualBucket]: "native-manual" },
  });
  await first.send("picked");
  await first.switchView({ activeSessionId: none, target: { sessionId: none } });
  await first.send("no profile");
  expect(runs).toEqual([
    { text: "picked", model: "native-manual" },
    { text: "no profile", model: "native-default" },
  ]);
  expect(toasts).toEqual([]);
});

test("new draft: waits for the list, then its single first send uses the profile model", async () => {
  const list = deferred<unknown[]>();
  listProfiles = () => list.promise;
  const { send } = await mount({
    sessions: [],
    view: { activeSessionId: null, target: { noRepo: true } },
  });
  await send("first");
  expect(runs).toEqual([]);
  expect(toasts.map((toast) => toast.message)).toEqual([LOADING_TEXT]);
  await act(async () => {
    list.resolve([writer]);
    await flushMicrotasks();
  });
  await send("first");
  expect(runs).toEqual([{ text: "first", model: "native-profile" }]);
});

test("switching to another workspace mid-send keeps the pinned first choice of the sending bucket", async () => {
  listProfiles = async (target) =>
    "sessionId" in target && target.sessionId.startsWith("a-")
      ? [writer]
      : [{ ...writer, runtime: { id: "native", model: "native-manual" } }];
  const a = `a-${sequence}`;
  const b = `b-${sequence}`;
  const { hook, latest } = await mount({
    sessions: [pendingSession(a), pendingSession(b)],
    view: { activeSessionId: a, target: { sessionId: a } },
  });
  expect(latest.current!.routing.status).toBe("ready");
  await act(async () => {
    const sending = hook.result.current.controller.send("from a");
    // The next render shows B with B's own loaded list before A's launch
    // re-validates its target.
    latest.current = {
      activeBucket: bucketKey(null, b),
      routing: {
        status: "ready",
        profiles: [{ ...writer, runtime: { id: "native", model: "native-manual" } }],
      },
    };
    void sending;
    await flushMicrotasks();
  });
  expect(runs).toEqual([{ text: "from a", model: "native-profile" }]);
  expect(toasts).toEqual([]);
});

test("an out-of-order answer for the previous workspace cannot route the current one", async () => {
  const lists = new Map<string, ReturnType<typeof deferred<unknown[]>>>();
  listProfiles = (target) => {
    const key = "sessionId" in target ? target.sessionId : "other";
    const entry = deferred<unknown[]>();
    lists.set(key, entry);
    return entry.promise;
  };
  const a = `ooa-${sequence}`;
  const b = `oob-${sequence}`;
  const { send, switchView } = await mount({
    sessions: [pendingSession(a), pendingSession(b)],
    view: { activeSessionId: a, target: { sessionId: a } },
  });
  await switchView({ activeSessionId: b, target: { sessionId: b } });
  await act(async () => {
    lists.get(a)!.resolve([writer]);
    await flushMicrotasks();
  });
  await send("to b");
  expect(runs).toEqual([]);
  expect(toasts.map((toast) => toast.message)).toEqual([LOADING_TEXT]);
  await act(async () => {
    lists.get(b)!.resolve([{ ...writer, runtime: { id: "native", model: "native-manual" } }]);
    await flushMicrotasks();
  });
  await send("to b");
  expect(runs).toEqual([{ text: "to b", model: "native-manual" }]);
});

test("a bound Session keeps its own model whatever the list state", async () => {
  const list = deferred<unknown[]>();
  listProfiles = () => list.promise;
  const id = `bound-${sequence}`;
  const bucket = bucketKey(null, id);
  const { send } = await mount({
    sessions: [{ id, title: id, createdAt: 1, updatedAt: 1, engineSessionId: id }],
    view: { activeSessionId: id, target: { sessionId: id } },
    overrides: { [bucket]: "native-manual" },
  });
  await send("while loading");
  await act(async () => {
    list.resolve([writer]);
    await flushMicrotasks();
  });
  await send("after load");
  expect(runs).toEqual([
    { text: "while loading", model: "native-manual" },
    { text: "after load", model: "native-manual" },
  ]);
  expect(toasts).toEqual([]);
});
