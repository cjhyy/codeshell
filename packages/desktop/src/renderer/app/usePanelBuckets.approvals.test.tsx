import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, useRef, useState } from "react";
import type { ApprovalRequestEnvelope } from "../../preload/types";
import { approvalKey } from "../approvals/approvalRecords";
import type { QuickChatSessionRef } from "../quickChatSession";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { bucketKey, type SessionIndex } from "../transcripts";
import type { ViewMode } from "../view";
ensureMiniDom();
const { usePanelBuckets } = await import("./usePanelBuckets");

const projectId = "approvals-project";
const mainBucket = bucketKey(projectId, "main");
const sideBucket = "quick-chat-bucket";
const envelope = (sessionId: string): ApprovalRequestEnvelope =>
  ({
    sessionId,
    requestId: "shared",
    request: { toolName: "Write", args: {}, description: "", riskLevel: "medium" },
  }) as ApprovalRequestEnvelope;
const side = envelope("quick-chat-session");
const main = envelope("main-engine");

let oldBridge: PropertyDescriptor | undefined;
let oldStorage: PropertyDescriptor | undefined;
let cleanupCalls: Array<[string, string]>;
let hook: Awaited<ReturnType<typeof renderHook<ReturnType<typeof useHarness>>>> | undefined;

function useHarness() {
  const [sessionIndices, setSessionIndices] = useState<Record<string, SessionIndex>>({
    [projectId]: {
      sessions: [{ id: "main", title: "Main", createdAt: 1, updatedAt: 1 }],
      activeSessionId: "main",
    },
  });
  const activeBucketRef = useRef(mainBucket);
  const sessionIndicesRef = useRef(sessionIndices);
  sessionIndicesRef.current = sessionIndices;
  const [, setViewMode] = useState<ViewMode>("chat");
  // A side chat whose panel tab is gone: its requests are stale.
  const [quickChatSessions, setQuickChatSessions] = useState<Record<string, QuickChatSessionRef>>({
    stale: {
      key: "stale",
      ownerBucket: mainBucket,
      tabId: "closed-tab",
      sessionId: side.sessionId!,
      bucket: sideBucket,
      cwd: null,
      sourceSessionId: null,
      contextMode: "blank",
      status: "ready",
      creationNonce: "nonce",
    } as unknown as QuickChatSessionRef,
  });
  const quickChatSessionsRef = useRef(quickChatSessions);
  quickChatSessionsRef.current = quickChatSessions;
  const [queue, setQueue] = useState([side, main]);
  const [approval, setApproval] = useState<ApprovalRequestEnvelope | null>(side);
  const approvalBucketsRef = useRef(
    new Map([
      [approvalKey(side), sideBucket],
      [approvalKey(main), mainBucket],
    ]),
  );
  usePanelBuckets({
    sessions: {
      activeBucket: mainBucket,
      activeProjectId: projectId,
      activeBucketRef,
      sessionIndices,
      sessionIndicesRef,
      setSessionIndices,
      materializeActiveSessionForPanel: () => activeBucketRef.current,
      appendReviewDraft: () => {},
    },
    quickChat: {
      quickChatSessions,
      setQuickChatSessions,
      setQuickChatDrafts: () => {},
      setQuickChatAttachments: () => {},
      quickChatSessionsRef,
    },
    controls: {
      gitReviewAvailable: true,
      engineToBucketRef: useRef(new Map([["main-engine", mainBucket]])),
      setPermissionOverrides: () => {},
      setModelOverrides: () => {},
      defaultPermissionMode: "default",
      quickChatDefaultModelKey: null,
      resolveEngineSessionIdForBucket: () => "main-engine",
      dispatch: () => {},
      approvalBucketsRef,
      setApprovalQueue: setQueue,
      setApproval,
      setBusyForKey: () => {},
    },
    stream: {
      runningBucketRef: useRef(null),
      coalescersRef: useRef(new Map()),
      coalescerSeqRef: useRef(new Map()),
      appliedSeqRef: useRef(new Map()),
    },
    shell: { toast: () => {}, t: (key) => key, setViewMode },
  });
  return { queue, approval, routes: approvalBucketsRef.current };
}

beforeEach(() => {
  ensureMiniDom();
  oldBridge = Object.getOwnPropertyDescriptor(window, "codeshell");
  oldStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  cleanupCalls = [];
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: {
      onBrowserAnchorFromPopout: () => () => {},
      onBrowserAnchorRemoveFromPopout: () => () => {},
      onBrowserAnchorUpdateFromPopout: () => () => {},
      syncBrowserAnchors: () => {},
      cleanupQuickChatSession: async (sessionId: string, claimId: string) => {
        cleanupCalls.push([sessionId, claimId]);
      },
    },
  });
});

afterEach(async () => {
  await hook?.unmount();
  hook = undefined;
  if (oldBridge) Object.defineProperty(window, "codeshell", oldBridge);
  else Reflect.deleteProperty(window, "codeshell");
  if (oldStorage) Object.defineProperty(globalThis, "localStorage", oldStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

test("closing a side chat drops its own approval and keeps another session's request with the same id", async () => {
  hook = await renderHook(useHarness);
  await act(flushMicrotasks);
  expect(hook.result.current.queue).toEqual([main]);
  expect(hook.result.current.approval).toBe(main);
  expect([...hook.result.current.routes.keys()]).toEqual([approvalKey(main)]);
  // Closing the side chat asks Main to delete its session; that request has to
  // settle inside this test rather than retry on timers into later test files.
  expect(cleanupCalls).toEqual([[side.sessionId!, "nonce"]]);
});
