import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { INITIAL_STATE } from "../types";
import { NO_REPO_KEY, saveSessionIndex } from "../transcripts";
import { useRunController } from "./useRunController";
import { transcriptsReducer } from "../transcriptsReducer";
import { runDeliveryCheck } from "./runDeliveryReconcile";
import type { SessionSnapshot } from "../../preload/session-stream-types";

const NOT_SENT = "agent/run was not sent: Desktop Host reconnecting (-32011)";
const UNKNOWN =
  "agent/run delivery is unknown; check the session before trying again: Desktop Host reconnecting: connection closed (-32011)";
const bucket = `${NO_REPO_KEY}::session`;
const originalTiming = { ...runDeliveryCheck };
let cleanup: (() => Promise<void>) | undefined;
let originalStorage: PropertyDescriptor | undefined;
let originalBridge: PropertyDescriptor | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  Object.assign(runDeliveryCheck, originalTiming);
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
  if (originalBridge) Object.defineProperty(window, "codeshell", originalBridge);
});

type Read = (sessionId: string, sinceSeq?: number) => Promise<SessionSnapshot>;

async function mount(read: Read) {
  ensureMiniDom();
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
  Object.assign(runDeliveryCheck, { retryDelaysMs: [1, 1], readTimeoutMs: 50 });
  const runs: Array<{
    text: string;
    clientMessageId: string;
    resolve: (value: unknown) => void;
    reject: (error: unknown) => void;
  }> = [];
  const reads: Array<[string, number | undefined]> = [];
  const state = { busy: false };
  const actions: any[] = [];
  const toasts: any[] = [];
  const noop = () => {};
  Object.assign(window, {
    codeshell: {
      log: noop,
      registerBrowserSessionBucket: noop,
      cancel: async () => ({ result: { ok: true } }),
      subscribeSession: (sessionId: string, sinceSeq?: number) => {
        reads.push([sessionId, sinceSeq]);
        return read(sessionId, sinceSeq);
      },
      run: (text: string, opts: { clientMessageId: string }) =>
        new Promise((resolve, reject) => {
          runs.push({ text, clientMessageId: opts.clientMessageId, resolve, reject });
        }),
    },
  });
  const index = {
    sessions: [{ id: "session", title: "Session", createdAt: 1, updatedAt: 1 }],
    activeSessionId: "session",
  };
  saveSessionIndex(null, index);
  const params: Parameters<typeof useRunController>[0] = {
    shell: {
      t: ((key: string) => key) as any,
      lang: "en",
      toast: (value) => toasts.push(value),
      setView: noop,
    },
    session: {
      activeProjectId: null,
      activeSessionId: "session",
      activeBucket: bucket,
      projects: [],
      sessionIndices: { [NO_REPO_KEY]: index },
      setSessionIndices: noop,
      ensureActiveSession: () => "session",
    },
    preferences: {
      permissionOverrides: {},
      setPermissionOverrides: noop,
      defaultPermissionMode: null,
      goalOverrides: {},
      setGoalOverrides: noop,
      modelOverrides: {},
      setModelOverrides: noop,
      quickChatDefaultModelKey: null,
      workbenchModelRoute: (target) =>
        target === bucket ? { key: "fixture-native" } : { reason: "reselect" },
      externalHandoffPending: false,
    },
    runtime: {
      setBusyForKey: (_key, value) => {
        state.busy = value;
      },
      runningBucketRef: { current: null },
      engineToBucketRef: { current: new Map() },
      noRepoCwdRef: { current: "/tmp" },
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
      transcriptsRef: { current: {} },
      dispatch: (action) => {
        actions.push(action);
        params.transcript.transcriptsRef.current = transcriptsReducer(
          params.transcript.transcriptsRef.current,
          action,
        );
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
  };
  const hook = await renderHook(() => useRunController(params));
  cleanup = hook.unmount;
  const send = async (text: string) => {
    let sent!: Promise<void>;
    await act(async () => {
      sent = hook.result.current.send(text);
      await flushMicrotasks();
    });
    // Wrapped: an async function would otherwise wait for the run itself.
    return [sent] as const;
  };
  const settle = async (sent: Promise<void>, fail: () => void) => {
    await act(async () => {
      fail();
      await sent;
      await flushMicrotasks();
    });
  };
  const notices = () =>
    actions.filter((action) => action.type === "system_notice").map((action) => action.text);
  const turnEnds = () => actions.filter((action) => action.type === "turn_end");
  const userBubbles = () =>
    (params.transcript.transcriptsRef.current[bucket]?.messages ?? []).filter(
      (message) => message.kind === "user",
    );
  return {
    hook,
    params,
    runs,
    reads,
    state,
    actions,
    toasts,
    send,
    settle,
    notices,
    turnEnds,
    userBubbles,
  };
}

const snapshot = (events: unknown[], topLevelRunning: boolean): SessionSnapshot => ({
  epoch: "epoch",
  nextSeq: events.length + 1,
  topLevelRunning,
  events: events.map((event, index) => ({ seq: index + 1, event })) as SessionSnapshot["events"],
});
const started = (clientMessageId: string, runId: string) => ({
  type: "session_started",
  sessionId: "session",
  promptTokens: 0,
  runId,
  clientMessageId,
});
const completed = (clientMessageId: string, runId: string) => ({
  type: "turn_complete",
  reason: "completed",
  runId,
  clientMessageId,
});

test("a command that was never sent is reported as unsent, without a check or a resend", async () => {
  const view = await mount(async () => {
    throw new Error("no read is needed for an unsent command");
  });
  const [sent] = await view.send("hello");
  expect(view.state.busy).toBe(true);
  await view.settle(sent, () => view.runs[0]!.reject(new Error(NOT_SENT)));

  expect(view.state.busy).toBe(false);
  expect(view.notices()).toEqual(["misc.runDelivery.notSent"]);
  expect(view.toasts).toEqual([{ message: "misc.runDelivery.notSent", variant: "error" }]);
  // Not an execution failure: no error terminal, and the text stays in the conversation.
  expect(view.turnEnds()).toEqual([]);
  expect(view.userBubbles()).toMatchObject([{ text: "hello" }]);
  expect(view.reads).toEqual([]);
  expect(view.runs).toHaveLength(1);
});

test("an unknown outcome keeps the run when the session shows this very turn running", async () => {
  let id = "";
  const pending = Promise.withResolvers<SessionSnapshot>();
  const view = await mount(() => pending.promise);
  const [sent] = await view.send("hello");
  id = view.runs[0]!.clientMessageId;
  await act(async () => {
    view.runs[0]!.reject(new Error(UNKNOWN));
    await flushMicrotasks();
  });
  // The read is in flight: nothing is cleared and nothing is called a failure.
  expect(view.state.busy).toBe(true);
  expect(view.toasts).toEqual([{ message: "misc.runDelivery.checking" }]);
  expect(view.notices()).toEqual([]);
  expect(view.reads).toEqual([["session", 0]]);

  await view.settle(sent, () => pending.resolve(snapshot([started(id, "run-1")], true)));
  expect(view.state.busy).toBe(true);
  expect(view.notices()).toEqual(["misc.runDelivery.running"]);
  expect(view.turnEnds()).toEqual([]);
  expect(view.reads).toHaveLength(1);
  expect(view.runs).toHaveLength(1);
});

test("an unknown outcome is released when the session shows this turn already ended", async () => {
  const view = await mount(async () =>
    snapshot(
      [
        started(view.runs[0]!.clientMessageId, "run-1"),
        completed(view.runs[0]!.clientMessageId, "run-1"),
      ],
      false,
    ),
  );
  const [sent] = await view.send("hello");
  await view.settle(sent, () => view.runs[0]!.reject(new Error(UNKNOWN)));
  expect(view.state.busy).toBe(false);
  expect(view.notices()).toEqual(["misc.runDelivery.finished"]);
  expect(view.turnEnds()).toEqual([]);
  expect(view.runs).toHaveLength(1);
});

test.each([
  ["no trace of this input", () => []],
  ["only an earlier turn", () => [started("earlier", "run-0"), completed("earlier", "run-0")]],
  [
    "another turn is the one running",
    (id: string) => [started(id, "run-1"), started("later", "run-2")],
  ],
  ["this turn started but the session is idle", (id: string) => [started(id, "run-1")], false],
  [
    "a run id from before this send",
    (id: string) => [started(id, "old-run"), completed(id, "old-run")],
  ],
] as const)(
  "without proof for this turn the outcome stays unknown (%s)",
  async (_name, events, running = true) => {
    const view = await mount(async () =>
      snapshot(events(view.runs.at(-1)!.clientMessageId), running as boolean),
    );
    // A turn that finished before this send must never be counted for it.
    view.params.transcript.dispatch({
      type: "user_message",
      bucket,
      text: "previous",
      clientMessageId: "previous",
    });
    for (const event of [started("previous", "old-run"), completed("previous", "old-run")])
      view.params.transcript.dispatch({ type: "stream", bucket, event: event as any });
    const [sent] = await view.send("hello");
    await view.settle(sent, () => view.runs[0]!.reject(new Error(UNKNOWN)));
    expect(view.state.busy).toBe(false);
    expect(view.notices()).toEqual(["misc.runDelivery.unknown"]);
    expect(view.toasts.at(-1)).toEqual({ message: "misc.runDelivery.unknown", variant: "error" });
    expect(view.turnEnds()).toEqual([]);
    expect(view.userBubbles().at(-1)).toMatchObject({ text: "hello" });
    expect(view.runs).toHaveLength(1);
  },
);

test("a check that cannot read stops after its bounded attempts and says unknown", async () => {
  const view = await mount(async () => {
    throw new Error("Desktop Host reconnecting (-32011)");
  });
  const [sent] = await view.send("hello");
  await view.settle(sent, () => view.runs[0]!.reject(new Error(UNKNOWN)));
  expect(view.reads).toHaveLength(3);
  expect(view.state.busy).toBe(false);
  expect(view.notices()).toEqual(["misc.runDelivery.unknown"]);
  expect(view.turnEnds()).toEqual([]);
  expect(view.runs).toHaveLength(1);
});

test("a read that never answers is abandoned at the deadline", async () => {
  const view = await mount(() => new Promise<SessionSnapshot>(() => {}));
  const [sent] = await view.send("hello");
  await act(async () => {
    view.runs[0]!.reject(new Error(UNKNOWN));
    await sent;
    await flushMicrotasks();
  });
  expect(view.reads).toHaveLength(1);
  expect(view.state.busy).toBe(false);
  expect(view.notices()).toEqual(["misc.runDelivery.unknown"]);
});

test("a check answered after the next turn began changes nothing", async () => {
  const pending = Promise.withResolvers<SessionSnapshot>();
  const view = await mount(() => pending.promise);
  const [first] = await view.send("first");
  const id = view.runs[0]!.clientMessageId;
  await act(async () => {
    view.runs[0]!.reject(new Error(UNKNOWN));
    await flushMicrotasks();
  });
  await act(async () => {
    view.hook.result.current.stop();
    await flushMicrotasks();
  });
  const [second] = await view.send("second");
  expect(view.runs).toHaveLength(2);
  expect(view.state.busy).toBe(true);
  const before = view.actions.length;
  await view.settle(first, () =>
    pending.resolve(snapshot([started(id, "run-1"), completed(id, "run-1")], false)),
  );
  expect(view.state.busy).toBe(true);
  expect(view.actions.length).toBe(before);
  await view.settle(second, () => view.runs[1]!.resolve({ reason: "completed" }));
  expect(view.state.busy).toBe(false);
  expect(view.notices()).toEqual([]);
});

test("the terminal already streamed for this turn settles an unknown outcome without a read", async () => {
  const view = await mount(async () => {
    throw new Error("the stream already answered");
  });
  const [sent] = await view.send("hello");
  const id = view.runs[0]!.clientMessageId;
  for (const event of [started(id, "run-1"), completed(id, "run-1")])
    view.params.transcript.dispatch({ type: "stream", bucket, event: event as any });
  await view.settle(sent, () => view.runs[0]!.reject(new Error(UNKNOWN)));
  expect(view.state.busy).toBe(false);
  expect(view.reads).toEqual([]);
  expect(view.notices()).toEqual([]);
  expect(view.toasts).toEqual([]);
  expect(view.turnEnds()).toEqual([]);
});

test("ordinary command errors keep their error terminal", async () => {
  const view = await mount(async () => {
    throw new Error("no read for an ordinary error");
  });
  const [sent] = await view.send("hello");
  const text = "Model said: agent/run was not sent: retry";
  await view.settle(sent, () => view.runs[0]!.reject(new Error(text)));
  expect(view.state.busy).toBe(false);
  expect(view.turnEnds()).toMatchObject([{ reason: "error", detail: text }]);
  expect(view.toasts).toEqual([{ message: text, variant: "error" }]);
  expect(view.notices()).toEqual([]);
  expect(view.reads).toEqual([]);
});
