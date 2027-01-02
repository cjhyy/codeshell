import { seedDirectory } from "../test-utils/directory.fixture";
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import type { SessionControlResult } from "@cjhyy/code-shell-core/session-v2";
import { connectDesktopSessions, hostAnswers } from "../test-utils/connectSessions.fixture";
import { endAcceptedTurn, untilTurnEnds } from "./acceptedTurns";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { NO_REPO_KEY } from "../transcripts";
import { useRunController } from "./useRunController";
import type { QueuedItem } from "../queuedInput";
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

async function mountSession(queued: QueuedItem[] = []) {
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
  const actions: unknown[] = [];
  const toasts: unknown[] = [];
  const noop = () => {};
  const offer = Promise.withResolvers<SessionControlResult>();
  const offers: string[] = [];
  const runs: Array<{ text: string; opts: any }> = [];
  Object.assign(window, {
    codeshell: {
      log: noop,
      registerBrowserSessionBucket: noop,
      markAttachmentsSent: async () => {},
      run: (text: string, opts: unknown) => {
        runs.push({ text, opts });
        return new Promise(() => {});
      },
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
      setBusyForKey: noop,
      runningBucketRef: { current: null },
      engineToBucketRef: { current: new Map() },
      noRepoCwdRef: { current: "/tmp" },
      quickChatSessionsRef: { current: {} },
      queuedInputs: {},
      setQueuedInputs: (update) => {
        params.runtime.queuedInputs =
          typeof update === "function" ? update(params.runtime.queuedInputs) : update;
      },
      busy: true,
      busyKeys: new Set([bucket]),
      steeredIdsRef: { current: new Set() },
      injectedSteerIdsRef: { current: new Set() },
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

  if (queued.length) params.runtime.queuedInputs[bucket] = queued;
  const sessions = await connectDesktopSessions({
    rows: () => [{ id: "session", updatedAt: 1 }],
    control: async ({ action }) => {
      offers.push(action.kind);
      return offer.promise;
    },
  });
  sessions.list();
  void untilTurnEnds(bucket, "turn");
  const hook = await renderHook(() => useRunController(params));
  cleanup = async () => {
    endAcceptedTurn(bucket);
    await hook.unmount();
    sessions.dispose();
  };
  return { hook, params, runs, offer, offers, sessions, bucket };
}

test("recovery holds pending launch and offered payloads until explicit fresh-ID confirmation", async () => {
  const attachments = [
    { kind: "file", path: "owned-fixture.txt", mime: "text/plain", size: 4 },
  ] as any;
  const view = await mountSession([
    { id: "old-offer", clientMessageId: "old-client", text: "queued text", attachments },
  ]);
  const { hook, params, runs, offer, offers, sessions, bucket } = view;
  await act(hostAnswers);
  expect(offers).toEqual(["append"]);
  let launch!: Promise<void>;
  await act(async () => {
    launch = hook.result.current.send("pending text", {
      clientMessageId: "pending-client",
      attachments,
    });
    hook.result.current.beginOutputHistoryRecovery();
    // The turn ended first: a late answer must not release the held copy.
    offer.resolve({ kind: "stale" });
    await launch;
    await hostAnswers();
  });
  expect(runs).toEqual([]);
  expect(hook.result.current.heldRecoveryInputs.map((item) => item.text)).toEqual([
    "queued text",
    "pending text",
  ]);
  expect(
    hook.result.current.heldRecoveryInputs.every(
      (item) => item.attachments?.[0] === attachments[0],
    ),
  ).toBe(true);
  expect(params.runtime.queuedInputs[bucket]).toBeUndefined();
  expect(params.runtime.steeredIdsRef.current.size).toBe(0);
  await act(async () => {
    hook.result.current.confirmHeldRecoveryInputs(); // still blocked
    await hook.result.current.send("late captured send", { attachments });
    await flushMicrotasks();
  });
  expect(runs).toEqual([]);
  expect(hook.result.current.heldRecoveryInputs).toHaveLength(3);
  await act(async () => {
    params.runtime.busy = false;
    params.runtime.busyKeys = new Set();
    endAcceptedTurn(bucket);
    hook.result.current.finishOutputHistoryRecovery();
    await hook.rerender();
  });
  expect(runs).toEqual([]); // successful join does not release held input
  await act(async () => {
    hook.result.current.confirmHeldRecoveryInputs();
    hook.result.current.confirmHeldRecoveryInputs(); // double click cannot duplicate
    await hook.rerender();
    await flushMicrotasks();
  });
  // They wait in the Host's queue as new messages, in the order they were held.
  await act(hostAnswers);
  const queued = sessions.waiting("session");
  expect(queued.map((item) => item.text)).toEqual([
    "queued text",
    "pending text",
    "late captured send",
  ]);
  expect((queued[0]!.payload as { attachments: unknown }).attachments).toEqual(attachments);
  expect(queued.map((item) => item.inputId)).not.toContain("old-client");
  expect(queued.map((item) => item.inputId)).not.toContain("pending-client");
  expect(runs).toEqual([]);
  // Only inputs this window still owns are held; nothing is rebuilt from a cache.
  expect(hook.result.current.heldRecoveryInputs).toEqual([]);
});

test("a message already handed over when recovery begins is kept for review, never sent again", async () => {
  const { hook, runs } = await mountSession();
  let launch!: Promise<void>;
  await act(async () => {
    launch = hook.result.current.send("in flight", { clientMessageId: "sent" });
    void launch;
    await hostAnswers();
  });
  expect(runs).toHaveLength(1);
  await act(async () => {
    hook.result.current.beginOutputHistoryRecovery();
    hook.result.current.finishOutputHistoryRecovery();
    hook.result.current.confirmHeldRecoveryInputs();
    await hostAnswers();
  });
  expect(hook.result.current.heldRecoveryInputs).toMatchObject([
    { clientMessageId: "sent", manualReviewOnly: "unconfirmed" },
  ]);
  expect(runs).toHaveLength(1);
});
