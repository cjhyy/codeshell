import { seedDirectory } from "../test-utils/directory.fixture";
import { afterEach, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import type { ActiveGoal } from "../types";
import { NO_REPO_KEY } from "../transcripts";
import { goalReplyKey } from "@cjhyy/code-shell-core/browser/session";
import { useRunController } from "./useRunController";
import { installDesktopSessions } from "../session-connection";
import { host, turnOf } from "../test-utils/v3Host.fixture";
import { delta, done, user, type Frame } from "../../../scripts/session-items-fixture";
import { mainChatReducer } from "./mainChatLocal";

let cleanup: (() => Promise<void>) | undefined;
let originalStorage: PropertyDescriptor | undefined;
let originalBridge: PropertyDescriptor | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
  if (originalBridge) Object.defineProperty(window, "codeshell", originalBridge);
});

const A = `${NO_REPO_KEY}::A`;
const B = `${NO_REPO_KEY}::B`;

/** Show a Goal for one conversation, as the Goal control read would. */
function showGoal(
  params: Parameters<typeof useRunController>[0],
  bucket: string,
  goal: ActiveGoal,
) {
  const local = { messages: [], activeGoal: goal };
  params.transcript.mainChat = { ...params.transcript.mainChat, [bucket]: local };
  params.transcript.mainChatRef.current = {
    ...params.transcript.mainChatRef.current,
    [bucket]: local,
  };
}
const runningGoal: ActiveGoal = {
  objective: "持续推进",
  goalId: "g1",
  revision: 1,
  round: 2,
  paused: false,
};

/** One busy external-runtime conversation, optionally with a queued follow-up. */
async function mountBusyExternal(goal: ActiveGoal | null, queued: boolean) {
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
  const yields: string[] = [];
  const nativeSteers: string[] = [];
  const cancels: Array<{ sessionId?: string; options?: { keepGoal?: boolean } }> = [];
  const noop = () => {};
  const actions: unknown[] = [];
  const toasts: unknown[] = [];
  const busyChanges: Array<[string, boolean]> = [];
  Object.assign(window, {
    codeshell: {
      log: noop,
      steer: async (sessionId: string) => {
        nativeSteers.push(sessionId);
        return { result: { accepted: true } };
      },
      registerBrowserSessionBucket: noop,
      cancel: async (sessionId?: string, options?: { keepGoal?: boolean }) => {
        cancels.push({ sessionId, options });
      },
      externalRuntime: {
        yieldGoal: async (sessionId: string) => {
          yields.push(sessionId);
          return true;
        },
      },
    },
  });
  const index = {
    sessions: [
      { id: "A", title: "A", createdAt: 1, updatedAt: 1 },
      { id: "B", title: "B", createdAt: 1, updatedAt: 1 },
    ],
    activeSessionId: "A",
  };
  seedDirectory(null, index);
  const params: Parameters<typeof useRunController>[0] = {
    shell: {
      t: ((key: string) => key) as any,
      lang: "en",
      toast: (value) => toasts.push(value),
      setView: noop,
    },
    session: {
      activeProjectId: null,
      activeSessionId: "A",
      activeBucket: A,
      projects: [],
      sessionIndices: { [NO_REPO_KEY]: index },
      setSessionIndices: noop,
      ensureActiveSession: () => "A",
    },
    preferences: {
      permissionOverrides: {},
      setPermissionOverrides: noop,
      goalOverrides: {},
      setGoalOverrides: noop,
      modelOverrides: { [A]: "codex/gpt-test" },
      setModelOverrides: noop,
      workbenchModelRoute: (bucket) =>
        bucket === A || bucket === B
          ? { key: params.preferences.modelOverrides[bucket] ?? "fixture-native" }
          : { reason: "reselect" },
      externalHandoffPending: false,
    },
    runtime: {
      setBusyForKey: (key, busy) => busyChanges.push([key, busy]),
      runningBucketRef: { current: A },
      engineToBucketRef: { current: new Map() },
      noRepoCwdRef: { current: "/tmp" },
      quickChatSessionsRef: { current: {} },
      queuedInputs: queued ? { [A]: [{ id: "q1", clientMessageId: "m1", text: "先做求职" }] } : {},
      setQueuedInputs: (update) => {
        params.runtime.queuedInputs =
          typeof update === "function" ? update(params.runtime.queuedInputs) : update;
      },
      busy: true,
      busyKeys: new Set([A]),
      relayingBuckets: new Set(),
      setRelayingBuckets: (update) => {
        params.runtime.relayingBuckets =
          typeof update === "function" ? update(params.runtime.relayingBuckets) : update;
      },
      steeredIdsRef: { current: new Set() },
      injectedSteerIdsRef: { current: new Set() },
      downgradeRunQueueRef: { current: Promise.resolve() } as any,
      queuedSeqRef: { current: 0 },
      busySinceRef: { current: new Map() },
      compactingBucketsRef: { current: new Set() },
      setCompactingBuckets: noop,
    },
    transcript: {
      dispatch: (action) => actions.push(action),
      mainChat: { [A]: { messages: [], activeGoal: goal } },
      mainChatRef: { current: { [A]: { messages: [], activeGoal: goal } } },
      dispatchMain: (action) => {
        params.transcript.mainChatRef.current = mainChatReducer(
          params.transcript.mainChatRef.current,
          action,
        );
      },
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
  await act(async () => {
    await flushMicrotasks();
  });
  return { hook, params, yields, cancels, nativeSteers, actions, toasts, busyChanges };
}

test("a follow-up behind a running external Goal stays queued and never steers the native engine", async () => {
  const { hook, params, yields, nativeSteers } = await mountBusyExternal(runningGoal, true);
  expect(yields).toEqual(["A"]);
  await act(async () => {
    await hook.rerender();
    await flushMicrotasks();
  });
  expect(yields).toEqual(["A"]);
  expect(params.runtime.queuedInputs[A]?.map((item) => item.id)).toEqual(["q1"]);
  expect(nativeSteers).toEqual([]);
});

// Main decides what the request means: a live Goal ends its run after the
// turn, and any provider that only lingers after its reply lets the message in.
test("a queued message asks a busy external turn to yield, with or without a live Goal", async () => {
  const paused = await mountBusyExternal({ ...runningGoal, paused: true }, true);
  expect(paused.yields).toEqual(["A"]);
  await cleanup?.();
  cleanup = undefined;
  const plain = await mountBusyExternal(null, true);
  expect(plain.yields).toEqual(["A"]);
});

test("interrupt-and-send keeps the Goal while Stop does not", async () => {
  const { hook, cancels } = await mountBusyExternal(runningGoal, false);
  await act(async () => {
    hook.result.current.forceSend("换个方向");
    await flushMicrotasks();
  });
  await act(async () => {
    hook.result.current.stop();
    await flushMicrotasks();
  });
  expect(cancels).toEqual([
    { sessionId: "A", options: { keepGoal: true } },
    { sessionId: "A", options: undefined },
  ]);
});

test("an active choice is sent straight to the question before the turn finishes", async () => {
  const goal = { ...runningGoal, openQuestion: "apply?" };
  const { hook, params, yields } = await mountBusyExternal(goal, false);
  const key = goalReplyKey(goal, goal.openQuestion)!;
  const answers: string[][] = [];
  // A stale renderer model or busy indicator must not decide if a question is live.
  params.preferences.modelOverrides = {};
  params.runtime.busyKeys = new Set();
  await hook.rerender();
  window.codeshell.externalRuntime!.answerRunningGoal = async (sessionId, replyKey, answer) => {
    answers.push([sessionId, replyKey, answer]);
    return true;
  };
  await act(async () =>
    hook.result.current.send("不同意", { bucket: A, continueGoal: true, goalReplyKey: key }),
  );
  expect(answers).toEqual([["A", key, "不同意"]]);
  expect(params.runtime.queuedInputs[A] ?? []).toEqual([]);
  expect(yields).toEqual([]);
});

test.each(["parked", "background", "changed", "paused"] as const)(
  "a queued Goal answer is bound to its question (%s)",
  async (next) => {
    const goal = { ...runningGoal, openQuestion: "允许测试输入吗？" };
    const { hook, params, yields } = await mountBusyExternal(goal, false);
    const key = goalReplyKey(goal, goal.openQuestion)!;
    const requests: Array<Record<string, unknown>> = [];
    window.codeshell.externalRuntime!.start = async () => ({ ok: true }) as never;
    window.codeshell.externalRuntime!.send = async (request) => {
      requests.push(request);
      return { ok: true } as never;
    };
    params.preferences.goalOverrides = { [A]: true };
    await act(async () => {
      hook.result.current.queueInput("稍后整理记录", { bucket: A });
      for (let i = 0; i < 3; i++)
        hook.result.current.queueInput("同意", { bucket: A, goalReplyKey: key });
      if (next === "background") {
        params.session.activeBucket = B;
        params.session.activeSessionId = "B";
        params.runtime.busy = false;
        showGoal(params, A, goal);
      }
      await hook.rerender();
    });
    expect(params.runtime.queuedInputs[A]?.map((item) => item.text)).toEqual([
      "同意",
      "稍后整理记录",
    ]);
    expect(yields).toEqual(["A"]);
    expect(requests).toHaveLength(0);
    // Clearing ordinary follow-ups leaves the separate answer receipt intact.
    window.codeshell.unsteer = (async () => ({})) as typeof window.codeshell.unsteer;
    hook.result.current.clearActiveQueuedInput();
    const otherMessages = next === "background" ? ["稍后整理记录"] : [];
    expect(params.runtime.queuedInputs[A]?.map((item) => item.text)).toEqual([
      "同意",
      ...otherMessages,
    ]);
    const parked = {
      ...runningGoal,
      round: 3,
      waitingForUser: next === "changed" ? "允许安装吗？" : goal.openQuestion,
      paused: next === "paused",
    };
    showGoal(params, A, parked);
    params.runtime.busy = false;
    params.runtime.busyKeys = new Set();
    await act(async () => {
      await hook.rerender();
      await flushMicrotasks();
    });
    expect((params.runtime.queuedInputs[A] ?? []).map((item) => item.text)).toEqual(otherMessages);
    if (next === "parked" || next === "background") {
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ sessionId: "A", text: "同意", goalReplyKey: key });
      expect(requests[0]!.goal).toBeUndefined();
    } else expect(requests).toHaveLength(0);
  },
);

test.each(["native", "external"] as const)(
  "a goal reply inherits its objective and preserves the next-message goal toggle (%s)",
  async (runtime) => {
    const { hook, params } = await mountBusyExternal(
      { ...runningGoal, waitingForUser: "这处可以接受吗？" },
      false,
    );
    const requests: Array<Record<string, unknown>> = [];
    const goalUpdates: unknown[] = [];
    params.preferences.goalOverrides = { [A]: true };
    params.preferences.setGoalOverrides = (update) => goalUpdates.push(update);
    params.runtime.busy = false;
    params.runtime.busyKeys = new Set();
    if (runtime === "native") {
      params.preferences.modelOverrides = {};
      window.codeshell.run = (async (_text, opts) => {
        requests.push(opts!);
        return {};
      }) as typeof window.codeshell.run;
    } else {
      window.codeshell.externalRuntime!.start = async () => ({ ok: true }) as never;
      window.codeshell.externalRuntime!.send = async (request) => {
        requests.push(request);
        return { ok: true } as never;
      };
    }
    await act(async () => {
      await hook.rerender();
    });
    await act(async () => {
      await hook.result.current.send("这处可接受", { bucket: A, continueGoal: true });
      await flushMicrotasks();
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.goal).toBeUndefined();
    expect(requests[0]!.disableGoal).toBeUndefined();
    expect(goalUpdates).toEqual([]);

    await act(async () => {
      await hook.result.current.send("普通输入框准备的下一个目标", { bucket: A });
      await flushMicrotasks();
    });
    expect(requests[1]!.goal).toBe("普通输入框准备的下一个目标");
    expect(goalUpdates).toHaveLength(1);
  },
);

test.each(["rejected", "early-error"] as const)(
  "a failed goal reply leaves the Goal's question shown (%s)",
  async (outcome) => {
    const goal = { ...runningGoal, waitingForUser: "这处可以接受吗？", activeMs: 5_000 };
    const { hook, params } = await mountBusyExternal(goal, false);
    params.preferences.modelOverrides = {};
    params.runtime.busy = false;
    params.runtime.busyKeys = new Set();
    window.codeshell.run = (async () =>
      outcome === "early-error"
        ? { reason: "model_error", text: "cannot start" }
        : Promise.reject(new Error("cannot start"))) as typeof window.codeshell.run;
    await act(async () => {
      await hook.rerender();
    });
    let result!: "resolved" | "rejected";
    await act(async () => {
      result = await hook.result.current.send("这处可接受", { bucket: A, continueGoal: true }).then(
        () => "resolved" as const,
        () => "rejected" as const,
      );
      await flushMicrotasks();
    });
    // The question is the Host's until the Goal control read says otherwise.
    expect(result).toBe("rejected");
    const current = params.transcript.mainChatRef.current[A]!.activeGoal!;
    expect(current.waitingForUser).toBe(goal.waitingForUser);
    expect(current.activeMs).toBe(5_000);
  },
);

test("a confirmed Stop retires the launch and warns when the marker was not saved", async () => {
  const { hook, toasts, busyChanges } = await mountBusyExternal(runningGoal, false);
  const message = "已停止，停止标记尚未保存。重启前请检查存储空间和写入权限。";
  window.codeshell.cancel = async () => ({
    jsonrpc: "2.0",
    id: "stop",
    result: { ok: true, stopped: true, stopSaved: false, message },
  });
  await act(async () => {
    hook.result.current.stop();
    await flushMicrotasks();
  });
  expect(busyChanges).toEqual([[A, false]]);
  expect(toasts).toMatchObject([{ variant: "error", message }]);
});

test.each(["rejected", "rpc-error", "not-stopped", "invalid"] as const)(
  "Stop keeps the launch live when cancellation is unconfirmed (%s)",
  async (failure) => {
    const { hook, params, actions, busyChanges, toasts } = await mountBusyExternal(
      runningGoal,
      false,
    );
    const startedAt = Date.now() - 4000;
    params.runtime.busySinceRef.current.set(A, startedAt);
    const cancel = Promise.withResolvers<Awaited<ReturnType<typeof window.codeshell.cancel>>>();
    let calls = 0;
    window.codeshell.cancel = () => {
      calls++;
      return cancel.promise;
    };
    await act(async () => {
      hook.result.current.stop();
      hook.result.current.stop();
      await flushMicrotasks();
      const rpc = { jsonrpc: "2.0", id: "stop" } as const;
      if (failure === "rejected") cancel.reject(new Error("revoked"));
      else if (failure === "rpc-error")
        cancel.resolve({ ...rpc, error: { code: -32001, message: "worker offline" } });
      else if (failure === "not-stopped")
        cancel.resolve({ ...rpc, result: { ok: true, stopped: false } });
      else cancel.resolve({ ...rpc, result: {} });
      await flushMicrotasks();
    });
    expect(calls).toBe(1);
    expect(busyChanges).toEqual([]);
    expect(actions).toEqual([]);
    expect(params.runtime.runningBucketRef.current).toBe(A);
    expect(params.runtime.busySinceRef.current.get(A)).toBe(startedAt);
    expect(toasts).toMatchObject([{ variant: "error" }]);
    window.codeshell.cancel = async () => ({ jsonrpc: "2.0", id: "retry", result: { ok: true } });
    await act(async () => {
      hook.result.current.stop();
      await flushMicrotasks();
    });
    expect(busyChanges).toEqual([[A, false]]);
    // The main chat shows the Host's interrupted turn; nothing is folded locally.
    expect(actions).toEqual([]);
  },
);

test("Stop waits for the external Host and only settles the clicked Session after switching", async () => {
  const { hook, params, actions, busyChanges } = await mountBusyExternal(runningGoal, false);
  const cancel = Promise.withResolvers<undefined>();
  const targets: Array<string | undefined> = [];
  window.codeshell.cancel = (id) => {
    targets.push(id);
    return cancel.promise;
  };
  params.session.sessionIndices[NO_REPO_KEY]!.sessions[0]!.engineSessionId = "provider-thread";
  await act(async () => {
    hook.result.current.stop();
    params.session.activeBucket = B;
    params.session.activeSessionId = "B";
    params.runtime.runningBucketRef.current = B;
    await hook.rerender();
  });
  expect(actions).toEqual([]);
  expect(busyChanges).toEqual([]);
  expect(targets).toEqual(["A"]);
  await act(async () => {
    cancel.resolve(undefined);
    await flushMicrotasks();
  });
  expect(busyChanges).toEqual([[A, false]]);
  expect(params.runtime.runningBucketRef.current).toBe(B);
  expect(actions).toEqual([]);
});

test.each(["external", "native", "already-stopping"])(
  "failed interrupt-and-send retains the queued draft without steering (%s)",
  async (mode) => {
    const { hook, params, actions, busyChanges, toasts, yields, nativeSteers } =
      await mountBusyExternal(runningGoal, false);
    if (mode === "native") params.preferences.modelOverrides = {};
    window.codeshell.cancel = async () => {
      throw new Error("unavailable");
    };
    await act(async () => {
      if (mode === "already-stopping") hook.result.current.stop();
      hook.result.current.forceSend("keep this draft");
      await flushMicrotasks();
      await hook.rerender();
    });
    expect(busyChanges).toEqual([]);
    expect(actions).toEqual([]);
    expect(params.runtime.queuedInputs[A]?.map((item) => item.text)).toEqual(["keep this draft"]);
    expect(params.runtime.relayingBuckets.has(A)).toBe(false);
    expect(toasts).toHaveLength(1);
    expect(yields).toEqual([]);
    expect(nativeSteers).toEqual([]);
    params.runtime.queuedInputs = {};
    await hook.rerender();
    params.runtime.queuedInputs = { [A]: [{ id: "fresh", clientMessageId: "new", text: "new" }] };
    await hook.rerender();
    expect(mode === "native" ? nativeSteers : yields).toEqual(["A"]);
  },
);

test.each(["native", "external", "native-complete"] as const)(
  "a live %s turn keeps its submitted identity across a model and tab change",
  async (runtime) => {
    const { hook, params, cancels, yields } = await mountBusyExternal(null, false);
    const native = runtime !== "external";
    const external = "codex/gpt-test";
    params.runtime.setBusyForKey = (bucket, active) => {
      const starts = params.runtime.busySinceRef.current;
      if (active) starts.set(bucket, 123);
      else starts.delete(bucket);
    };
    const sessions = params.session.sessionIndices[NO_REPO_KEY]!.sessions;
    sessions[0]!.engineSessionId = native ? "engine-A" : "provider-thread";
    sessions[1]!.engineSessionId = "engine-B";
    params.preferences.modelOverrides = native ? {} : { [A]: external };
    params.runtime.busy = false;
    params.runtime.busyKeys = new Set();
    const submitted: string[] = [];
    const turn = Promise.withResolvers<void>();
    window.codeshell.run = (async (_text, options) => {
      submitted.push(options!.sessionId!);
      await turn.promise;
      return {};
    }) as typeof window.codeshell.run;
    window.codeshell.externalRuntime!.start = async () => ({ ok: true }) as never;
    window.codeshell.externalRuntime!.send = async (request) => {
      submitted.push(request.sessionId);
      await turn.promise;
      return { ok: true } as never;
    };
    await hook.rerender();
    let sending!: Promise<void>;
    await act(async () => {
      sending = hook.result.current.send("first");
      await flushMicrotasks();
    });
    const owner = native ? "engine-A" : "A";
    expect(submitted).toEqual([owner]);

    params.preferences.modelOverrides = native ? { [A]: external } : {};
    params.session.activeBucket = B;
    params.session.activeSessionId = "B";
    params.runtime.runningBucketRef.current = B;
    params.runtime.busyKeys = new Set([A, B]);
    params.runtime.busy = true;
    params.runtime.queuedInputs = { [A]: [{ id: "q", clientMessageId: "q", text: "later" }] };
    await hook.rerender();
    expect(hook.result.current.resolveEngineSessionIdForBucket(B)).toBe("engine-B");
    expect(hook.result.current.resolveEngineSessionIdForBucket(A)).toBe(owner);
    expect(yields).toEqual(native ? [] : ["A"]);
    if (runtime === "native-complete") {
      params.runtime.engineToBucketRef.current.set(owner, B);
      expect(hook.result.current.resolveEngineSessionIdForBucket(A)).toBeUndefined();
      params.runtime.engineToBucketRef.current.set(owner, A);
      // Host turn_complete can clear busy before the original send promise settles.
      params.runtime.setBusyForKey(A, false);
      expect(hook.result.current.resolveEngineSessionIdForBucket(A)).toBe("A");
    } else {
      await act(async () => {
        hook.result.current.stop(A);
        await flushMicrotasks();
      });
      expect(cancels.map((call) => call.sessionId)).toEqual([owner]);
    }
    await act(async () => {
      turn.resolve();
      await sending;
    });
    if (native) expect(hook.result.current.resolveEngineSessionIdForBucket(A)).toBe("A");
  },
);

test.each([
  ["running", [user("ask"), delta("partial")], { expectedRunId: "run-shown" }],
  ["finished", [user("ask"), delta("text"), done("text")], undefined],
] as Array<[string, Frame[], object | undefined]>)(
  "Stop names the run on screen (%s)",
  async (_state, frames, expected) => {
    const { hook, cancels } = await mountBusyExternal(null, false);
    const h = await host({ A: turnOf(frames, "run-shown") });
    const controls: unknown[] = [];
    Object.assign(h.handlers, {
      "session-v2/sessions/control": ({ sessionId, action }: any) => {
        controls.push({ sessionId, action });
        return { kind: "completed", value: { ok: true, stopped: true } };
      },
    });
    h.client.dispose();
    let emit!: (event: any) => void;
    const bridge = {
      listen(fn: (event: any) => void) {
        emit = fn;
        return () => {};
      },
    };
    Object.assign(window.codeshell, { sessionV3: bridge });
    const shell = installDesktopSessions(bridge as any, new EventTarget() as any);
    try {
      await act(async () => {
        emit({
          type: "ready",
          frameGeneration: 1,
          retireSession() {},
          request: async (method: string, params: unknown) => ({
            ok: true,
            result: await (h.handlers as any)[method](params),
          }),
        });
        await shell.ready();
        await shell.client.open("A");
      });
      expect(shell.client.current?.state.turns.at(-1)?.turnId).toBe("run-shown");
      const refresh = spyOn(shell.client.current!, "refresh");
      try {
        await act(async () => {
          hook.result.current.stop();
          await flushMicrotasks();
        });
        expect(cancels).toEqual([]);
        expect(controls).toEqual(
          expected ? [{ sessionId: "A", action: { kind: "stop", ...expected } }] : [],
        );
        // An already finished turn must refresh, never cancel the following turn.
        if (!expected) expect(refresh).toHaveBeenCalledTimes(1);
      } finally {
        refresh.mockRestore();
      }
    } finally {
      shell.dispose();
    }
  },
);

/** A busy native conversation whose steer reply is lost, then its turn ends. */
async function loseSteerReply(error: string, removed: boolean) {
  const view = await mountBusyExternal(null, false);
  const { hook, params } = view;
  params.preferences.modelOverrides = {};
  const steers: string[] = [];
  const revoked: string[] = [];
  const runs: Array<{ text: string; clientMessageId?: string }> = [];
  window.codeshell.steer = async (_session, _text, id) => {
    steers.push(id!);
    throw new Error(error);
  };
  window.codeshell.unsteer = async (_session, id) => {
    revoked.push(id);
    return { jsonrpc: "2.0", id: "unsteer", result: { ok: true, removed } };
  };
  window.codeshell.run = ((text: string, options: { clientMessageId?: string }) => {
    runs.push({ text, clientMessageId: options.clientMessageId });
    return new Promise(() => undefined);
  }) as typeof window.codeshell.run;
  const render = () =>
    act(async () => {
      await hook.rerender();
      await flushMicrotasks();
    });
  params.runtime.queuedInputs = {
    [A]: [{ id: "q1", clientMessageId: "m1", text: "also check the title" }],
  };
  await render();
  await render();
  const endTurn = async () => {
    params.runtime.busy = false;
    params.runtime.busyKeys = new Set();
    await render();
    await render();
  };
  return { ...view, steers, revoked, runs, render, endTurn };
}

const LOST = "agent/steer delivery is unknown; check the session before trying again: timed out";

test("a steer whose outcome is unknown is kept as unconfirmed and never sent again by itself", async () => {
  const view = await loseSteerReply(LOST, false);
  expect(view.steers).toEqual(["q1"]);
  expect(view.params.runtime.queuedInputs[A]).toMatchObject([{ id: "q1", unconfirmed: true }]);
  await view.endTurn();
  expect(view.revoked).toEqual(["q1"]);
  expect(view.steers).toEqual(["q1"]);
  expect(view.runs).toEqual([]);
  expect(view.params.runtime.queuedInputs[A]).toMatchObject([{ id: "q1", unconfirmed: true }]);

  // The user decides, and the message keeps its identity so Core can drop a repeat.
  await act(async () => view.hook.result.current.resendUnconfirmedInput("q1"));
  await view.render();
  expect(view.runs).toEqual([{ text: "also check the title", clientMessageId: "m1" }]);
});

test("an unconfirmed steer the engine gives back was never delivered, so it is sent normally", async () => {
  const view = await loseSteerReply(LOST, true);
  await view.endTurn();
  await view.render();
  expect(view.revoked).toEqual(["q1"]);
  expect(view.runs).toEqual([{ text: "also check the title", clientMessageId: "m1" }]);
  expect(view.params.runtime.queuedInputs[A] ?? []).toEqual([]);
});

test("an unconfirmed message neither blocks later ones nor joins an interrupt-and-send", async () => {
  const view = await loseSteerReply(LOST, false);
  await act(async () => {
    view.hook.result.current.forceSend("new direction");
    await flushMicrotasks();
  });
  await view.endTurn();
  await view.render();
  expect(view.runs.map((run) => run.text)).toEqual(["new direction"]);
  expect(view.params.runtime.queuedInputs[A]?.map((item) => item.id)).toEqual(["q1"]);
  // Nothing is left in the engine to revoke, so the entry can simply be dismissed.
  await act(async () => view.hook.result.current.removeActiveQueuedInput("q1"));
  expect(view.params.runtime.queuedInputs[A] ?? []).toEqual([]);
});
