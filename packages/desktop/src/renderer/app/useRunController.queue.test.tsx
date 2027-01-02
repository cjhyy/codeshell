import type { SessionControl, SessionControlResult } from "@cjhyy/code-shell-core/session-v2";
import { seedDirectory } from "../test-utils/directory.fixture";
import { afterEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { historyBridge } from "../../../scripts/history-page-fixture";
import { WorkbenchDirectoryGate } from "../WorkbenchDirectoryGate";
import { workbenchDirectory } from "../workbenchDirectory";
import { captureWorkbenchPort } from "../session-connection";
import { endAcceptedTurn, followAcceptedTurn, untilTurnEnds } from "./acceptedTurns";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { NO_REPO_KEY } from "../transcripts";
import { useRunController } from "./useRunController";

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

const scenarios = [
  "run",
  "compaction",
  "lost completion",
  "offline end",
  "foreground",
  "unconfirmed",
  "removed",
  "append-inserted",
  "append-pending",
  "append-queued",
  "append-unknown",
  "append-stale",
  "lost-enqueue",
  "stop-running",
  "stop-launching",
];
test.each(scenarios)(
  "checks queued delivery against the current workbench directory (%s)",
  async (work) => {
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
    let disabledGoal: boolean | undefined;
    const runs: Array<{ task: string; sessionId?: string; clientMessageId?: string }> = [];
    const noop = () => {};
    const toasts: unknown[] = [];
    Object.assign(window, {
      codeshell: {
        log: noop,
        registerBrowserSessionBucket: noop,
        cancel: async () => {},
        run: (
          task: string,
          opts: { sessionId?: string; clientMessageId?: string; disableGoal?: boolean },
        ) => {
          disabledGoal = opts.disableGoal;
          runs.push({ task, sessionId: opts?.sessionId, clientMessageId: opts?.clientMessageId });
          return new Promise(() => undefined);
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
    const A = `${NO_REPO_KEY}::A`;
    const B = `${NO_REPO_KEY}::B`;
    const stopping = work.startsWith("stop-");
    const busyKeys = new Set(work === "compaction" || work === "stop-launching" ? [] : [A]);
    const params: Parameters<typeof useRunController>[0] = {
      shell: { t: ((key: string) => key) as any, lang: "en", toast: (note) => toasts.push(note), setView: noop },
      session: {
        activeProjectId: null,
        // The user queued a follow-up in A while it ran, then switched to B.
        activeSessionId: "B",
        activeBucket: B,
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
        modelOverrides: {},
        setModelOverrides: noop,
        workbenchModelRoute: (bucket) =>
          bucket === A || bucket === B ? { key: "fixture-native" } : { reason: "reselect" },
        externalHandoffPending: false,
      },
      runtime: {
        setBusyForKey: (key, value) => {
          if (value) busyKeys.add(key);
          else busyKeys.delete(key);
        },
        runningBucketRef: { current: null },
        engineToBucketRef: { current: new Map() },
        noRepoCwdRef: { current: "/tmp" },
        quickChatSessionsRef: { current: {} },
        queuedInputs: { [A]: [{ id: "q1", clientMessageId: "m1", text: "then step two" }] },
        setQueuedInputs: (update) => {
          params.runtime.queuedInputs =
            typeof update === "function" ? update(params.runtime.queuedInputs) : update;
        },
        busy: false,
        busyKeys: new Set(busyKeys),
        relayingBuckets: new Set(),
        setRelayingBuckets: noop,
        steeredIdsRef: { current: new Set() },
        injectedSteerIdsRef: { current: new Set() },
        downgradeRunQueueRef: { current: Promise.resolve() } as any,
        queuedSeqRef: { current: 0 },
        busySinceRef: { current: new Map() },
        compactingBucketsRef: { current: new Set(work === "compaction" ? [A] : []) },
        setCompactingBuckets: noop,
      },
      transcript: {
        dispatch: noop,
        mainChat: {},
        mainChatRef: { current: {} },
        dispatchMain: noop,
      },
      approvals: {
        approval: null,
        approvalQueue: [],
        setApprovalQueue: noop,
        setApproval: noop,
        approvalBucketsRef: { current: new Map() },
      },
    };
    if (work === "compaction") {
      params.runtime.queuedInputs[A]![0]!.suppressGoal = true;
      params.preferences.goalOverrides = { [A]: true };
    }
    const reconnect = work !== "run" && work !== "compaction";
    if (work === "unconfirmed") params.runtime.queuedInputs[A]![0]!.unconfirmed = true;
    if (stopping || work === "lost-enqueue") {
      Object.assign(params.session, { activeBucket: A, activeSessionId: "A" });
      params.runtime.queuedInputs = {};
    }
    const gate = Promise.withResolvers<void>();
    let listings = 0;
    const controls: SessionControl[] = [];
    const offered = Promise.withResolvers<SessionControlResult>();
    const queueActions: string[] = [];
    let queued: { id: string; inputId: string; text: string } | undefined;
    const host = historyBridge({
      ...(work === "lost-enqueue" && {
        queue({ hostId, sessionId, action }) {
          if (action.kind === "enqueue") {
            queued = action.item;
            throw Error("reply lost");
          }
          return {
            hostId,
            sessionId,
            generation: "g",
            version: queued ? 2 : 1,
            paused: true,
            items: queued
              ? [{ ...queued, mine: true, createdAt: 1, status: "queued" as const }]
              : [],
          };
        },
      }),
      ...(stopping && {
        // Sent from another client, so this window only shows it.
        queue({ hostId, sessionId, action }) {
          if (action.kind !== "read") queueActions.push(action.kind);
          return {
            hostId, sessionId, generation: "g", version: 1, paused: false,
            items: [{ id: "q1", inputId: "m1", text: "later", mine: false, createdAt: 1, status: "queued" }],
          };
        },
      }),
      async control({ sessionId, action }) {
        expect(sessionId).toBe("A");
        controls.push(action);
        if (action.kind === "stop") return { kind: "completed", value: { ok: true, stopped: true } };
        if (action.kind === "append") return offered.promise;
        return { kind: "completed", value: { removed: true } };
      },
      projects: () => [project],
      rows: () =>
        index.sessions
          .filter((entry) => work !== "removed" || listings < 2 || entry.id !== "A")
          .map((entry) => ({ ...entry, projectId: project })),
      list: async () => {
        if (++listings > 1) await gate.promise;
      },
    });
    const project: string = host.bridge.unassignedProject;
    let controller!: ReturnType<typeof useRunController>;
    const mountWorkbench = async () => {
      Object.assign(window.codeshell, { sessionV3: host.bridge });
      const root = createRoot(document.createElement("div"));
      function Controller() {
        controller = useRunController(params);
        return null;
      }
      const rerender = () =>
        act(async () => {
          root.render(
            <WorkbenchDirectoryGate>
              <Controller />
            </WorkbenchDirectoryGate>,
          );
          await flushMicrotasks();
        });
      await rerender();
      expect(listings).toBe(1);
      return {
        rerender,
        unmount: async () => {
          endAcceptedTurn(A);
          await act(async () => root.unmount());
          workbenchDirectory.disconnect();
        },
      };
    };
    const hook = reconnect
      ? await mountWorkbench()
      : await renderHook(() => useRunController(params));
    cleanup = hook.unmount;
    expect(runs).toEqual([]);

    if (work === "lost-enqueue") {
      await act(async () => {
        controller.queueInput("once", { clientMessageId: "keep-this-id" });
        await flushMicrotasks();
      });
      await hook.rerender();
      expect(params.runtime.queuedInputs[A]).toMatchObject([
        { clientMessageId: "keep-this-id", hostQueued: true },
      ]);
      expect(controller.heldRecoveryInputs).toEqual([]);
      expect(toasts).not.toContainEqual(
        expect.objectContaining({ message: "misc.app.queueChangeFailed" }),
      );
      return;
    }
    const finish = () => {
      busyKeys.delete(A);
      params.runtime = { ...params.runtime, busyKeys: new Set(busyKeys) };
      endAcceptedTurn(A);
    };
    if (work.startsWith("append-")) {
      void untilTurnEnds(A, "first");
      params.runtime.busyKeys = new Set(busyKeys);
      await hook.rerender();
      expect(controls).toMatchObject([
        { kind: "append", expectedRunId: "first", inputId: "m1", id: "q1" },
      ]);
      finish();
      await hook.rerender();
      expect(runs).toEqual([]);
      const kind = work.slice("append-".length) as "inserted" | "pending" | "queued" | "unknown" | "stale";
      await act(async () => {
        offered.resolve(kind === "unknown" || kind === "stale" ? { kind } : { kind, turnId: "first" });
        await flushMicrotasks();
      });
      await hook.rerender();
      expect(controls.map(c => c.kind)).toEqual(kind === "pending" ? ["append", "withdraw"] : ["append"]);
      if (kind === "unknown") {
        expect(params.runtime.queuedInputs[A]).toMatchObject([{ clientMessageId: "m1", unconfirmed: true }]);
        expect(runs).toEqual([]);
      } else {
        expect(params.runtime.queuedInputs[A] ?? []).toEqual([]);
        expect(runs).toEqual(kind === "inserted" ? [] : [
          { task: "then step two", sessionId: "A", clientMessageId: "m1" },
        ]);
      }
      // The turn being over is no failure: the message is simply the next one.
      expect(toasts).toEqual([]);
      return;
    }
    if (stopping) {
      expect(params.runtime.queuedInputs[A]).toMatchObject([{ id: "q1", otherSender: true }]);
      if (work === "stop-running") {
        // No selected turn or acceptance yet. A click cannot cancel the whole Session.
        await act(async () => {
          controller.stop();
          await flushMicrotasks();
        });
        expect(controls).toEqual([]);
        void untilTurnEnds(A, "running");
      }
      await act(async () => {
        // A Goal continuation can launch immediately despite another sender’s backlog.
        if (work === "stop-launching") void controller.send("now", { continueGoal: true });
        controller.stop();
        await flushMicrotasks();
      });
      // The Host holds the queue when Stop reaches it. A launch it never saw is this window's.
      expect(controls).toEqual(work === "stop-running" ? [{ kind: "stop", expectedRunId: "running" }] : []);
      expect(queueActions).toEqual(work === "stop-running" ? [] : ["pause"]);
      expect(runs).toEqual([]);
      return;
    }
    if (work === "lost completion") {
      void followAcceptedTurn(
        {
          port: captureWorkbenchPort(),
          projectId: null,
          sessionId: "A",
          bucket: A,
          turnId: "first",
          ended: untilTurnEnds(A, "first"),
        },
        finish,
      );
    }
    if (reconnect) await act(async () => host.send({ type: "disconnected" }));
    params.runtime.compactingBucketsRef.current = new Set();
    if (work !== "lost completion") finish();
    if (work === "foreground") {
      params.session.activeBucket = A;
      params.session.activeSessionId = "A";
    }
    await hook.rerender();
    if (reconnect) {
      expect(runs).toEqual([]);
      await act(async () => {
        host.ready();
        await flushMicrotasks();
      });
      expect(listings).toBe(2);
      expect(busyKeys.has(A)).toBe(work === "lost completion");
      expect(runs).toEqual([]);
      expect(params.runtime.queuedInputs[A]?.[0]?.clientMessageId).toBe("m1");
      await act(async () => {
        gate.resolve();
        await flushMicrotasks();
      });
      expect(params.runtime.busyKeys.has(A)).toBe(false);
      await hook.rerender();
    }
    if (work === "unconfirmed" || work === "removed") {
      expect(runs).toEqual([]);
      if (work === "unconfirmed")
        expect(params.runtime.queuedInputs[A]).toMatchObject([
          { clientMessageId: "m1", unconfirmed: true },
        ]);
      return;
    }
    expect(runs).toEqual([{ task: "then step two", sessionId: "A", clientMessageId: "m1" }]);
    expect(params.runtime.queuedInputs[A] ?? []).toEqual([]);
    if (work === "compaction") expect(disabledGoal).toBe(true);
    expect(busyKeys.has(A)).toBe(true);
    expect(busyKeys.has(B)).toBe(false);

    // Re-rendering does not send the same item twice.
    params.runtime = { ...params.runtime, busyKeys: new Set(busyKeys) };
    await act(async () => {
      await hook.rerender();
      await flushMicrotasks();
    });
    expect(runs).toHaveLength(1);
  },
);
