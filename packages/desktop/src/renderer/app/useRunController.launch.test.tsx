import { seedDirectory } from "../test-utils/directory.fixture";
import { useWorkbenchFeed } from "./useWorkbenchFeed";
import { afterEach, expect, test } from "bun:test";
import { historyBridge } from "../../../scripts/history-page-fixture";
import { installDesktopSessions } from "../session-connection";
import { SESSION_INPUT_NOT_POSTED } from "../../shared/agent-delivery";
import { act } from "react";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { NO_REPO_KEY } from "../transcripts";
import { useRunController } from "./useRunController";
import { acceptedTurn, endAcceptedTurn } from "./acceptedTurns";
import { mainChatReducer } from "./mainChatLocal";

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}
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

test.each([
  "feed-stop",
  "feed-route",
  "feed-start",
  "feed-post",
  "feed-unknown",
  "feed-goal",
  "feed-running-goal",
  "feed-joining-goal",
  "feed-replace",
  "feed-accepted",
  "feed-accepted-late",
  "feed-rejected",
  "feed-occupied",
  "before-submit",
  "terminal-before-stop",
  "late-stop",
  "failed-stop",
  "old-resolve",
  "old-reject",
  "current-reject",
  "stream-error",
  "remote-abort",
  "next-reject",
] as const)("run promise settlement preserves the current launch (%s)", async (settlement) => {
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
  const first = deferred();
  const second = deferred();
  let calls = 0;
  let busy = false;
  const actions: unknown[] = [];
  const toasts: any[] = [];
  const noop = () => {};
  Object.assign(window, {
    codeshell: {
      log: noop,
      registerBrowserSessionBucket: noop,
      cancel: async () => {},
      run: () => (++calls === 1 ? first.promise : second.promise),
    },
  });
  const index = {
    sessions: [{ id: "session", title: "Session", createdAt: 1, updatedAt: 1 }],
    activeSessionId: "session",
  };
  seedDirectory(null, index);
  const bucket = `${NO_REPO_KEY}::session`;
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
      goalOverrides: {},
      setGoalOverrides: noop,
      modelOverrides: {},
      setModelOverrides: noop,
      workbenchModelRoute: (target) =>
        target === bucket ? { key: "fixture-native" } : { reason: "reselect" },
      externalHandoffPending: false,
    },
    runtime: {
      setBusyForKey: (_key, value) => {
        busy = value;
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
      mainChat: {},
      mainChatRef: { current: {} },
      dispatchMain: (action) => {
        actions.push(action);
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
  if (settlement.startsWith("feed-")) {
    const reads: string[] = [];
    let occupied = false;
    const host = historyBridge({
      rows: () =>
        settlement === "feed-occupied"
          ? [
              {
                id: "session",
                updatedAt: 1,
                projectId: host.bridge.unassignedProject,
                ...(occupied && { link: "occupied" as const }),
              },
            ]
          : [],
      ...(settlement === "feed-occupied" && {
        receipt: (p) => ({ ...p, status: "rejected" as const, message: "Session occupied" }),
      }),
      read(method) {
        reads.push(method);
      },
    });
    if (settlement === "feed-start") Object.assign(index.sessions[0]!, { pendingFirstRun: true });
    const accepting = settlement.startsWith("feed-accepted") || settlement === "feed-rejected";
    if (accepting) {
      const since = params.runtime.busySinceRef.current;
      params.runtime.setBusyForKey = (key, value) => {
        busy = value;
        if (value) since.set(key, since.get(key) ?? 1);
        else {
          since.delete(key);
          endAcceptedTurn(key);
        }
      };
    }
    const joining = settlement === "feed-joining-goal";
    const live = joining || settlement === "feed-running-goal";
    const choices: string[] = [];
    const attempts: Array<{ clientMessageId: string; attachments?: unknown }> = [];
    let starts = 0;
    const posted = Promise.withResolvers<void>();
    const run = (_text: string, opts: { clientMessageId: string; attachments?: unknown }) => {
      attempts.push(opts);
      posted.resolve();
      return attempts.length === 1 ? first.promise : second.promise;
    };
    Object.assign(window.codeshell, {
      sessionV3: host.bridge,
      run,
      markAttachmentsSent: async () => {},
      externalRuntime: {
        answerRunningGoal: async (_session: string, _key: string, _text: string, id: string) => {
          choices.push(id);
          return false;
        },
        start: () => { starts++; throw Error("Unexpected renderer start"); },
        send: (opts: any) => run(opts.text, opts),
      },
    });
    const root = installDesktopSessions(
      host.bridge,
      Object.assign(new EventTarget(), { hidden: false }),
    );
    await root.ready();
    const current = () => root.client.localInputs("session", host.bridge.unassignedProject);
    let valid = true;
    const external = settlement === "feed-start" || settlement === "feed-occupied";
    params.preferences.workbenchModelRoute = () =>
      valid ? { key: external ? "codex/gpt-5.6" : "fixture-native" } : { reason: "reselect" };
    const goal = {
      goalId: "g",
      objective: "objective",
      waitingForUser: "which?",
      revision: 1,
      round: 1,
      paused: false,
      setAtMs: 1,
    };
    if (settlement === "feed-goal" || live) {
      params.transcript.mainChat = { [bucket]: { messages: [], activeGoal: goal } };
      params.transcript.mainChatRef.current = params.transcript.mainChat;
    }
    const hook = await renderHook(() => useRunController(params));
    cleanup = async () => {
      await hook.unmount();
      root.dispose();
    };
    const attachments = live
      ? []
      : [
          {
            id: "a",
            sessionId: "session",
            kind: "file" as const,
            origin: "picker" as const,
            path: "a",
            absPath: "a",
            size: 8,
            sha256: "digest",
            createdAt: 1,
            originalName: "sample.txt",
          },
        ];
    let restored = 0;
    const onUnsent = () => {
      restored++;
    };
    const options = {
      attachments,
      displayText: "visible",
      onUnsent,
      continueGoal: settlement === "feed-goal" || live,
      goalReplyKey: live ? JSON.stringify(["g", 1, "which?"]) : undefined,
    };
    let id = "";
    if (settlement === "feed-occupied") {
      await act(async () => {
        const launch = hook.result.current.send("wire", options);
        await posted.promise;
        id = current()[0]!.clientMessageId;
        occupied = true;
        await root.client.open("session");
        expect(root.client.occupiedSession("session")).toBeDefined();
        first.reject(Error("unknown"));
        await launch;
        await flushMicrotasks();
      });
      expect(reads).toContain("session-v2/sessions/getInputReceipt");
      expect(current()).toMatchObject([{ status: "unsent", input: { text: "wire", attachments } }]);
      expect(current()[0]!.clientMessageId).not.toBe(id);
      expect(attempts).toHaveLength(1);
      return;
    }
    if (joining) {
      busy = true;
      params.runtime.busySinceRef.current.set(bucket, 1);
      await act(async () => {
        const send = hook.result.current.send("wire", options);
        await flushMicrotasks();
        first.resolve({ ok: true, accepted: true, turnId: "existing" });
        await send;
      });
      expect(choices).toEqual([]);
      expect(attempts).toHaveLength(1);
      expect(current()[0]?.status).toBe("accepted");
      expect(busy).toBe(true);
      expect(acceptedTurn(bucket)).toBeUndefined();
      return;
    }
    if (accepting) {
      let ended = false;
      let launch!: Promise<void>;
      await act(async () => {
        launch = hook.result.current.send("wire", options).then(() => void (ended = true));
        id = current()[0]!.clientMessageId;
        await flushMicrotasks();
        // A very short turn can end before its acceptance is read.
        if (settlement === "feed-accepted-late") params.runtime.setBusyForKey(bucket, false);
        first.resolve(
          settlement === "feed-rejected"
            ? { ok: false, reason: "input_rejected", text: "no vision" }
            : { ok: true, accepted: true, turnId: "turn-1" },
        );
        await flushMicrotasks();
      });
      if (settlement === "feed-rejected") {
        await launch;
        expect(busy).toBe(false);
        expect(toasts).toEqual([{ message: "no vision", variant: "error" }]);
        // The refused identity is spent: a retry is a new input.
        const [row] = current();
        expect(current()).toHaveLength(1);
        expect(row).toMatchObject({ status: "unsent", input: { text: "wire" } });
        expect(row!.clientMessageId).not.toBe(id);
        await act(async () => {
          hook.result.current.retryInput(row!.clientMessageId);
          await flushMicrotasks();
        });
        expect(attempts.at(-1)).toMatchObject({ clientMessageId: row!.clientMessageId });
        return;
      }
      expect(current()[0]?.status).toBe("accepted");
      expect(restored).toBe(0);
      if (settlement === "feed-accepted") {
        // The turn is still running: only the Session's own end releases it.
        expect(busy).toBe(true);
        expect(ended).toBe(false);
        expect(acceptedTurn(bucket)).toBe("turn-1");
        await act(async () => {
          params.runtime.setBusyForKey(bucket, false);
          await flushMicrotasks();
        });
      }
      await launch;
      expect(busy).toBe(false);
      expect(acceptedTurn(bucket)).toBeUndefined();
      expect(attempts).toHaveLength(1);
      return;
    }
    await act(async () => {
      const launch = hook.result.current.send("wire", options).catch(() => {});
      expect(current()).toHaveLength(1);
      id = current()[0]!.clientMessageId;
      expect(current()[0]?.input).toMatchObject({
        text: "wire",
        displayText: "visible",
        attachments,
      });
      expect(root.client.localInputs("other", host.bridge.unassignedProject)).toEqual([]);
      expect(attempts).toHaveLength(0);
      if (settlement === "feed-route" || live) valid = false;
      if (settlement === "feed-replace") {
        host.send({ type: "disconnected" });
        host.ready();
      }
      if (settlement === "feed-stop") hook.result.current.stop();
      if (settlement === "feed-goal") valid = false;
      await flushMicrotasks();
      if (external) {
        await posted.promise;
        expect(current()[0]?.status).toBe("sending");
        expect(starts).toBe(0);
        expect(attempts[0]).toMatchObject({ model: "codex/gpt-5.6" });
        expect(attempts[0]).not.toHaveProperty("startup");
        first.reject(Error(SESSION_INPUT_NOT_POSTED));
      }
      if (settlement === "feed-post" || settlement === "feed-unknown")
        first.reject(Error(settlement === "feed-post" ? SESSION_INPUT_NOT_POSTED : "unknown"));
      await launch;
      await flushMicrotasks();
    });
    expect(busy).toBe(false);
    expect(restored).toBe(0);
    expect(params.runtime.queuedInputs).toEqual({});
    expect(actions.some((action: any) => action.type === "user_message")).toBe(false);
    if (settlement === "feed-unknown") {
      expect(current()[0]?.status).toBe("unknown");
      hook.result.current.retryInput(id);
      expect(attempts).toHaveLength(1);
      expect(reads).toContain("session-v2/sessions/getInputReceipt");
      return;
    }
    // The Goal's question is never cleared locally; an unsent reply leaves it shown.
    if (settlement === "feed-goal")
      expect(params.transcript.mainChatRef.current[bucket]?.activeGoal?.waitingForUser).toBe(
        "which?",
      );
    expect(current()[0]?.status).toBe("unsent");
    expect(attempts.length).toBe(settlement === "feed-post" || external ? 1 : 0);
    valid = true;
    await act(async () => {
      hook.result.current.retryInput(id);
      hook.result.current.retryInput(id);
      await flushMicrotasks();
      first.resolve({ ok: true });
      second.resolve({ ok: true });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await flushMicrotasks();
    });
    if (live) {
      expect(choices).toEqual([]);
      expect(attempts.at(-1)).toMatchObject({
        goalContinuation: { goalId: "g", revision: 1, questionKey: options.goalReplyKey },
      });
    }
    expect(attempts).toHaveLength(settlement === "feed-post" || external ? 2 : 1);
    expect(attempts.at(-1)).toMatchObject({
      clientMessageId: id,
      ...(live ? {} : { attachments }),
    });
    expect(current()).toHaveLength(1);
    expect(current()[0]?.status).toBe("accepted");
    return;
  }
  const hook = await renderHook(() => useRunController(params));
  cleanup = hook.unmount;
  let oldRun!: Promise<void>;
  let newRun!: Promise<void>;
  let cancels = 0;
  if (settlement === "before-submit")
    window.codeshell.cancel = async () => {
      cancels++;
    };
  await act(async () => {
    oldRun = hook.result.current.send("old");
    if (settlement === "before-submit") hook.result.current.stop();
    await flushMicrotasks();
  });
  if (settlement === "before-submit") {
    await oldRun;
    expect(calls).toBe(0);
    expect(cancels).toBe(0);
    expect(busy).toBe(false);
    expect(actions.filter((action: any) => action.type === "turn_end")).toEqual([]);
    return;
  }
  expect(calls).toBe(1);
  if (settlement === "terminal-before-stop") {
    const cancel = Promise.withResolvers<undefined>();
    window.codeshell.cancel = () => cancel.promise;
    await act(async () => {
      hook.result.current.stop();
      cancel.resolve(undefined);
      await flushMicrotasks();
      first.resolve({ reason: "completed" });
      await oldRun;
    });
    expect(actions.filter((action: any) => action.type === "turn_end")).toEqual([]);
    expect(busy).toBe(false);
    return;
  }
  if (["stream-error", "remote-abort", "next-reject"].includes(settlement)) {
    await act(async () => {
      first.reject(new Error("RPC initialization rejected"));
      await oldRun;
      await flushMicrotasks();
    });
    // Main conversations show the Host's terminal; the rejection itself is a toast.
    expect(busy).toBe(false);
    expect(actions.filter((action: any) => action.type === "turn_end")).toHaveLength(0);
    expect(toasts).toHaveLength(1);
    if (settlement !== "next-reject") return;
    await act(async () => {
      newRun = hook.result.current.send("next real failure");
      await flushMicrotasks();
      second.reject(new Error("next RPC failure"));
      await newRun;
      await flushMicrotasks();
    });
    expect(actions.filter((action: any) => action.type === "turn_end")).toHaveLength(0);
    expect(toasts.at(-1)).toMatchObject({ message: "next RPC failure", variant: "error" });
    return;
  }
  if (settlement === "late-stop" || settlement === "failed-stop") {
    const cancel = Promise.withResolvers<undefined>();
    window.codeshell.cancel = () => cancel.promise;
    await act(async () => {
      hook.result.current.stop();
      await flushMicrotasks();
    });
    if (settlement === "failed-stop") {
      await act(async () => {
        cancel.reject(new Error("revoked"));
        await flushMicrotasks();
        first.reject(new Error("run failed after cancellation was refused"));
        await oldRun;
      });
      expect(busy).toBe(false);
      expect(actions.filter((action: any) => action.type === "turn_end")).toEqual([]);
      expect(toasts).toContainEqual(
        expect.objectContaining({ message: "run failed after cancellation was refused" }),
      );
      return;
    }
    await act(async () => {
      first.resolve({ reason: "completed" });
      await oldRun;
      newRun = hook.result.current.send("next");
      await flushMicrotasks();
      cancel.resolve(undefined);
      await flushMicrotasks();
    });
    expect(calls).toBe(2);
    expect(busy).toBe(true);
    expect(actions.filter((action: any) => action.type === "turn_end")).toEqual([]);
    second.resolve({ reason: "completed" });
    await newRun;
    return;
  }
  if (settlement === "current-reject") {
    await act(async () => {
      first.reject(new Error("worker disconnected during the turn"));
      await oldRun;
      await flushMicrotasks();
    });
    expect(busy).toBe(false);
    expect(actions.filter((action: any) => action.type === "turn_end")).toEqual([]);
    expect(toasts).toContainEqual(
      expect.objectContaining({ message: "worker disconnected during the turn", variant: "error" }),
    );
    return;
  }
  await act(async () => {
    hook.result.current.stop();
    newRun = hook.result.current.send("new");
    await flushMicrotasks();
  });
  expect(calls).toBe(2);
  expect(busy).toBe(true);
  const before = actions.length;
  await act(async () => {
    if (settlement === "old-reject") first.reject(new Error("late old failure"));
    else first.resolve({ reason: "aborted_streaming" });
    await oldRun;
    await flushMicrotasks();
  });
  expect(busy).toBe(true);
  expect(actions.length).toBe(before);
  await act(async () => {
    second.resolve({ reason: "completed" });
    await newRun;
    await flushMicrotasks();
  });
  expect(busy).toBe(false);
});

test("workbench waits for registration, fences a late page and keeps history reads out of the live slot", async () => {
  ensureMiniDom();
  originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  originalBridge = Object.getOwnPropertyDescriptor(window, "codeshell");
  const slow = deferred();
  const opened: string[] = [],
    watches: string[] = [];
  let first = true;
  const host = historyBridge({
    rows: () => ["a", "b", "detail"].map((id) => ({ id, updatedAt: 1 })),
    async read(method, args) {
      if (method === "session-v2/sessions/open") {
        opened.push(args.sessionId);
        if (args.sessionId === "a" && first) {
          first = false;
          await slow.promise;
        }
      }
      if (method === "session-v2/sessions/subscribe") watches.push(args.sessionId);
    },
  });
  Object.assign(window, { codeshell: { sessionV3: host.bridge } });
  const owner = installDesktopSessions(
    host.bridge,
    Object.assign(new EventTarget(), { hidden: false }),
  );
  await owner.ready();
  const client = owner.client;
  let alias = "";
  let selected = "a",
    pending = true;
  const hook = await renderHook(() =>
    useWorkbenchFeed({
      bucket: "p::" + (alias || selected),
      sessionId: selected,
      projectId: "p",
      pending,
      setBusyForKey: () => {},
      queuedInputs: {},
      setQueuedInputs: () => {},
      steeredIdsRef: { current: new Set() },
      injectedSteerIdsRef: { current: new Set() },
      mainChatRef: { current: {} },
      dispatchMain: () => {},
    }),
  );
  cleanup = async () => {
    await hook.unmount();
    owner.dispose();
  };
  const key = {
    sessionId: "a",
    projectId: "p",
    hostId: "host",
    inputId: "local",
    operationId: "local",
  };
  await act(async () => {
    client.stageInput({ ...key, input: { text: "local" }, channel: "native" }).unsent();
  });
  expect(hook.result.current.phase).toBe("draft");
  expect(opened).toEqual([]);
  pending = false;
  await hook.rerender();
  expect(opened).toEqual(["a"]);
  selected = "b";
  await hook.rerender();
  await act(async () => {
    slow.resolve(undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));
  });
  expect(watches).toEqual(["b"]);
  expect(client.current?.state.session?.sessionId).toBe("b");
  expect(client.current?.state.optimistic).toEqual([]);
  await act(async () => {
    const detail = client.inspect("detail", "p");
    try {
      await detail.view.refresh();
      expect(detail.view.state.optimistic).toEqual([]);
    } finally {
      detail.close();
    }
  });
  expect(watches).toEqual(["b"]);
  selected = "a";
  await hook.rerender();
  await act(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  });
  expect(client.current?.state.optimistic[0]?.status).toBe("unsent");
  expect(watches).toEqual(["b", "a"]);
  // An old desktop alias can become the canonical id without changing
  // the authorized engine session. The new bucket still needs a live view.
  alias = "canonical";
  await hook.rerender();
  expect(client.selectedSessionId).toBe("a");
  expect(client.current?.state.optimistic).toHaveLength(1);
  expect(watches).toEqual(["b", "a"]);
  await act(async () => {
    host.send({ type: "disconnected" });
    host.ready();
    await owner.ready();
  });
  expect(client.current?.state.optimistic).toHaveLength(1);
  expect(client.selectedSessionId).toBe("a");
  await act(async () =>
    host.send({
      type: "notice",
      notice: { method: "session-v2/accessRevoked", params: { sessionId: "a" } },
    }),
  );
  expect(client.current).toBeUndefined();
  // The history goes; the person's own unsent message does not.
  expect(client.localInputs("a", "p").map((input) => input.status)).toEqual(["unsent"]);
  expect(client.retryInput(key)).toBeUndefined();
});
