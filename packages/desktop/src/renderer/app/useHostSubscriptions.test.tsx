import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, useReducer, type SetStateAction } from "react";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { loadProjects, saveProjects, type TrackedProject } from "../projects";
import {
  bucketKey,
  loadSessionIndex,
  NO_REPO_KEY,
  saveSessionIndex,
  type SessionIndex,
} from "../transcripts";
import { compactSidebarSessions, sortSidebarSessions } from "../sidebarSessionVisibility";
import { mainChatReducer, type MainChatAction, type MainChatLocalMap } from "./mainChatLocal";
import { serverResolvedQuestionLabel, useHostSubscriptions } from "./useHostSubscriptions";
import { approvalKey } from "../approvals/approvalRecords";
import type { PendingQuestion } from "./questionCards";
import type { TFunction } from "../i18n/I18nProvider";
import { type ApprovalState, type AskUserMessage, type Message } from "../types";
import type { ApprovalRequestEnvelope, ApprovalResolvedEnvelope } from "../../preload/types";
import type { PermissionMode } from "../chat/PermissionPill";
import { bindThemeSoundPlayer, ThemeAudioPlayback, ThemeSoundPlayer } from "../theme-audio";

function cell<T>(value: T) {
  const state = {
    value,
    set(action: SetStateAction<T>) {
      state.value =
        typeof action === "function" ? (action as (current: T) => T)(state.value) : action;
    },
  };
  return state;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const project: TrackedProject = {
  id: "project",
  name: "CodeShell",
  path: "/work/codeshell",
  roots: [{ id: "root", path: "/work/codeshell", name: "CodeShell", addedAt: 1 }],
  primaryRootId: "root",
  addedAt: 1,
};
const announcement = (sessionId: string) => ({
  sessionId,
  cwd: project.path,
  title: "New work",
  prompt: "Check the document for changes",
  clientMessageId: `request:${sessionId}`,
});

/** The card store, plus a test-only wholesale replacement of one bucket's cards. */
type CardAction =
  | MainChatAction
  | { type: "hydrate"; bucket: string; state: { messages: readonly Message[] } };
function cardsReducer(map: MainChatLocalMap, action: CardAction): MainChatLocalMap {
  if (action.type !== "hydrate") return mainChatReducer(map, action);
  const messages = action.state.messages.filter((m): m is AskUserMessage => m.kind === "ask_user");
  return {
    ...map,
    [action.bucket]: { messages, activeGoal: map[action.bucket]?.activeGoal ?? null },
  };
}
let dispatchCards: (action: CardAction) => void = () => {};

describe("host subscriptions and recovery", () => {
  let hook: Awaited<ReturnType<typeof renderHook<void>>> | undefined;
  let savedStorage: PropertyDescriptor | undefined;
  let savedBridge: PropertyDescriptor | undefined;
  let savedProjects: TrackedProject[];
  let listeners: Map<string, (value: any) => void>;
  let indices: ReturnType<typeof cell<Record<string, SessionIndex>>>;
  let collapsed: ReturnType<typeof cell<Set<string>>>;
  let revealed: ReturnType<typeof cell<Record<string, string>>>;
  let params: Parameters<typeof useHostSubscriptions>[0];
  let actions: CardAction[];
  let busy: Set<string>;
  let resolveCwds: (cwds: string[]) => Promise<unknown[]>;
  let readApprovals: () => Promise<ApprovalRequestEnvelope[]>;
  let approvals: ReturnType<typeof cell<ApprovalRequestEnvelope[]>>;
  let currentApproval: ReturnType<typeof cell<ApprovalState>>;
  let approveCalls: unknown[][];
  let permissionReads: string[];
  let readPermissionSettings: (sessionId: string) => Promise<Record<string, unknown> | null>;
  let userSettings: Record<string, unknown>;
  const approval = (requestId = "approval-one", toolName = "Write"): ApprovalRequestEnvelope => ({
    sessionId: "pinned-1",
    requestId,
    request: {
      toolName,
      description: "Confirm the requested operation",
      args: {
        question: "Choose a target",
        options: [{ label: "Read only", description: "Inspect" }],
      },
      riskLevel: "medium",
    },
  });

  beforeEach(() => {
    ensureMiniDom();
    savedStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    savedBridge = Object.getOwnPropertyDescriptor(window, "codeshell");
    savedProjects = loadProjects();
    const storage = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    });
    saveProjects([project]);
    indices = cell<Record<string, SessionIndex>>({
      project: {
        sessions: Array.from({ length: 5 }, (_, index) => ({
          id: `pinned-${index}`,
          title: `Pinned ${index}`,
          createdAt: 1,
          updatedAt: 10 - index,
          pinned: true,
        })),
        activeSessionId: "pinned-4",
      },
      [NO_REPO_KEY]: { sessions: [], activeSessionId: null },
    });
    saveSessionIndex("project", indices.value.project!);
    collapsed = cell(new Set(["project", "unrelated"]));
    revealed = cell<Record<string, string>>({});
    actions = [];
    busy = new Set();
    listeners = new Map();
    resolveCwds = async () => [{ projectId: "project", rootId: "root", created: false }];
    readApprovals = async () => [];
    approvals = cell<ApprovalRequestEnvelope[]>([]);
    currentApproval = cell<ApprovalState>(null);
    approveCalls = [];
    permissionReads = [];
    readPermissionSettings = async () => ({});
    userSettings = {};
    const subscribe = (name: string) => (listener: (value: any) => void) => {
      listeners.set(name, listener);
      return () => {
        listeners.delete(name);
      };
    };
    Object.defineProperty(window, "codeshell", {
      configurable: true,
      value: {
        log: () => {},
        projectRegistry: { resolveForCwdBatch: (cwds: string[]) => resolveCwds(cwds) },
        registerBrowserSessionBucket: () => {},
        getPendingApprovals: () => readApprovals(),
        getConfigurationSettings: ({ sessionId }: { sessionId: string }) => {
          permissionReads.push(sessionId);
          return readPermissionSettings(sessionId);
        },
        getSettings: async () => userSettings,
        approve: async (...args: unknown[]) => {
          approveCalls.push(args);
        },
        mobileRemote: { notifyApprovalResolved: async () => {} },
        externalRuntime: { onSessionState: subscribe("onExternalSessionState") },
        ...Object.fromEntries(
          [
            "onStreamEvent",
            "onAutomationSession",
            "onMobileSession",
            "onPetDelegationSession",
            "onApprovalRequest",
            "onApprovalResolved",
            "onMobileSessionSettings",
            "onStatus",
            "onAgentLifecycle",
            "onWorktreeCleanupSkipped",
          ].map((name) => [name, subscribe(name)]),
        ),
      },
    });
    params = {
      services: {
        toast: () => {},
        t: ((key: string) => key) as any,
        dispatchQuestion: (action) => actions.push(action),
      },
      routing: {
        engineToBucketRef: { current: new Map() },
        sessionIndicesRef: { current: indices.value },
        runningBucketRef: { current: null },
        injectedSteerIdsRef: { current: new Set() },
        steeredIdsRef: { current: new Set() },
        activeBucketRef: { current: bucketKey("project", "pinned-4") },
        quickChatSessionsRef: { current: {} },
        questionHoldersRef: { current: {} },
      },
      permissions: {
        approvalBucketsRef: { current: new Map() },
        setApprovalQueue: approvals.set,
        setApproval: currentApproval.set,
        setPermissionOverrides: () => {},
      },
      sessions: {
        setQueuedInputs: () => {},
        setUnreadBuckets: () => {},
        setSessionIndices: indices.set,
        setProjects: () => {},
        setQuickChatSessions: () => {},
        setCollapsedProjects: collapsed.set,
        setRevealedSessionIds: revealed.set,
        setModelOverrides: () => {},
      },
      activity: {
        setLifecycle: () => {},
        setBusyKeys: () => {},
        setBusyForKey: (key, value) => {
          if (value) busy.add(key);
          else busy.delete(key);
        },
      },
    };
  });

  test("background failures retain their source conversation and structured exit details", async () => {
    const notices: Parameters<typeof params.services.toast>[0][] = [];
    params.services.toast = (notice) => notices.push(notice);
    params.routing.engineToBucketRef.current.set("shell-session", "project::pinned-1");
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onStreamEvent")!({
        sessionId: "shell-session",
        event: {
          type: "background_agent_completed",
          agentId: "bg-server",
          workKind: "shell",
          command: "python3 learning_server.py",
          description: "Background shell exited (signal SIGTERM)",
          status: "failed",
          signal: "SIGTERM",
          enqueuedAt: 1,
        },
      });
      await flushMicrotasks();
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]?.sessionId).toBe("shell-session");
    expect(notices[0]?.message).toContain("SIGTERM");
    expect(notices[0]?.variant).toBe("error");
    expect(notices[0]?.detail).toContain("workId: bg-server");
    expect(notices[0]?.detail).toContain("sessionId: shell-session");
  });

  test.each([
    ["completed", "completed"],
    ["aborted_streaming", "cancelled"],
    ["aborted_tools", "cancelled"],
    ["model_error", "failed"],
    ["image_error", "failed"],
    ["prompt_too_long", "failed"],
    ["replay_incomplete", "failed"],
    ["batch_incomplete", "failed"],
    ["unverified_write", "failed"],
    ["max_turns", "completed"],
    ["goal_budget_exhausted", "completed"],
    ["hook_stopped", "completed"],
    ["stop_hook_prevented", "completed"],
  ])("automation %s retains its actual terminal status %s", async (reason, status) => {
    const sessionId = "automation-session";
    const bucket = bucketKey("project", sessionId);
    const index: SessionIndex = {
      sessions: [
        {
          id: sessionId,
          engineSessionId: sessionId,
          title: "Automation",
          source: "automation",
          runStatus: "running",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      activeSessionId: sessionId,
    };
    indices.value = { project: index };
    saveSessionIndex("project", index);
    params.routing.sessionIndicesRef.current = indices.value;
    params.routing.engineToBucketRef.current.set(sessionId, bucket);
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onStreamEvent")!({
        sessionId,
        event: { type: "turn_complete", reason },
      });
      await flushMicrotasks();
    });
    expect(indices.value.project?.sessions[0]?.runStatus).toBe(status);
    expect(loadSessionIndex("project").sessions[0]?.runStatus).toBe(status);
  });

  test.each(["exited", "gave_up"])(
    "Core %s clears only its own running Sessions before external ownership events arrive",
    async (type) => {
      const native = bucketKey("project", "native");
      const external = bucketKey("project", "external");
      const automation = bucketKey("project", "automation");
      const clocks = new Map([
        [native, 1],
        [external, 2],
        [automation, 3],
      ]);
      busy = new Set(clocks.keys());
      params.routing.engineToBucketRef.current = new Map([
        ["native", native],
        ["external", external],
        ["automation", automation],
      ]);
      params.routing.runningBucketRef.current = external;
      params.activity.setBusyKeys = (action) => {
        busy = typeof action === "function" ? action(busy) : action;
      };
      params.activity.setBusyForKey = (key, value) => {
        if (value) busy.add(key);
        else {
          busy.delete(key);
          clocks.delete(key);
        }
      };
      hook = await renderHook(() => useHostSubscriptions(params));
      await act(async () => {
        listeners.get("onAgentLifecycle")!({ type, code: 1, sessionIds: ["native"] });
      });
      expect([...busy]).toEqual([external, automation]);
      expect([...clocks.keys()]).toEqual([external, automation]);
      expect(params.routing.runningBucketRef.current).toBe(external);
    },
  );

  test("an empty worker ownership list never falls back to every Session", async () => {
    const external = bucketKey("project", "external");
    busy.add(external);
    params.routing.engineToBucketRef.current.set("external", external);
    params.activity.setBusyKeys = (action) => {
      busy = typeof action === "function" ? action(busy) : action;
    };
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onAgentLifecycle")!({ type: "exited", code: 0, sessionIds: [] });
    });
    expect(busy.has(external)).toBe(true);
  });

  test("legacy worker exit clears native routes while retaining known external runtimes", async () => {
    const native = bucketKey("project", "native");
    const external = bucketKey("project", "external");
    busy = new Set([native, external]);
    params.routing.engineToBucketRef.current = new Map([
      ["native", native],
      ["external", external],
    ]);
    params.activity.setBusyKeys = (action) => {
      busy = typeof action === "function" ? action(busy) : action;
    };
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onExternalSessionState")!({ sessionId: "external", active: true });
      listeners.get("onAgentLifecycle")!({ type: "exited", code: 1 });
    });
    expect([...busy]).toEqual([external]);
  });

  test("theme sounds follow top-level completion and live approvals without replaying restored requests", async () => {
    const sounds: string[] = [];
    class Recorder extends ThemeAudioPlayback {
      override async play(src: string): Promise<boolean> {
        sounds.push(src);
        return true;
      }
    }
    let now = 0;
    const player = new ThemeSoundPlayer(
      new Recorder(),
      () => ({ enabled: true, soundVolume: 0.3, musicVolume: 0.5 }),
      () => true,
      () => (now += 1_000),
    );
    player.setPack({
      id: "test",
      name: "Test",
      swatch: "180 50% 50%",
      colors: { light: {}, dark: {} },
      sounds: { complete: "done.wav", approval: "ask.wav", error: "error.wav" },
    });
    const unbind = bindThemeSoundPlayer(player);
    try {
      readApprovals = async () => [approval("restored")];
      params.routing.engineToBucketRef.current.set("pinned-1", "project::pinned-1");
      hook = await renderHook(() => useHostSubscriptions(params));
      await act(async () => {
        await flushMicrotasks();
      });
      expect(sounds).toEqual([]);
      await act(async () => {
        const stream = listeners.get("onStreamEvent")!;
        stream({
          sessionId: "pinned-1",
          seq: 1,
          event: { type: "turn_complete", reason: "completed", agentId: "child" },
        });
        stream({
          sessionId: "pinned-1",
          seq: 2,
          event: { type: "turn_complete", reason: "aborted_streaming" },
        });
        stream({
          sessionId: "pinned-1",
          seq: 3,
          event: { type: "turn_complete", reason: "completed" },
        });
        stream({
          sessionId: "pinned-1",
          seq: 3,
          event: { type: "turn_complete", reason: "completed" },
        });
        stream({ sessionId: "pinned-1", seq: 4, event: { type: "error", error: "failure" } });
        listeners.get("onApprovalRequest")!(approval("live"));
        await flushMicrotasks();
      });
      expect(sounds).toEqual(["done.wav", "error.wav", "ask.wav"]);
    } finally {
      unbind();
    }
  });

  afterEach(async () => {
    await hook?.unmount();
    hook = undefined;
    saveProjects(savedProjects);
    if (savedStorage) Object.defineProperty(globalThis, "localStorage", savedStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
    if (savedBridge) Object.defineProperty(window, "codeshell", savedBridge);
    else Reflect.deleteProperty(window, "codeshell");
  });

  test("a reconnect discards stale approvals while retaining newer live requests and resolutions", async () => {
    let status!: (status: "ready" | "reconnecting") => void;
    window.codeshell.onDesktopHostStatus = (cb) => {
      status = cb;
      cb("ready");
      return () => {};
    };
    const gone = approval("gone"),
      kept = approval("kept"),
      resolved = approval("resolved"),
      fresh = approval("fresh");
    readApprovals = async () => [gone, kept];
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(flushMicrotasks);
    expect(approvals.value.map((row) => row.requestId)).toEqual(["gone", "kept"]);
    const next = deferred<ApprovalRequestEnvelope[]>();
    readApprovals = () => next.promise;
    await act(async () => {
      status("reconnecting");
      status("ready");
      listeners.get("onApprovalResolved")!({ requestId: resolved.requestId, approved: false });
      listeners.get("onApprovalRequest")!(fresh);
      next.resolve([kept, resolved]);
      await flushMicrotasks();
    });
    expect(approvals.value.map((row) => row.requestId).sort()).toEqual(["fresh", "kept"]);
    expect(approveCalls).toEqual([]);
  });
  test("restores pending approvals after live listeners register and keeps the originating bucket", async () => {
    const read = deferred<ApprovalRequestEnvelope[]>();
    readApprovals = () => {
      expect(listeners.has("onApprovalRequest")).toBe(true);
      expect(listeners.has("onApprovalResolved")).toBe(true);
      return read.promise;
    };
    hook = await renderHook(() => useHostSubscriptions(params));
    const env = approval();
    await act(async () => {
      listeners.get("onApprovalRequest")!(env);
      read.resolve([env, env]);
      await flushMicrotasks();
      listeners.get("onApprovalRequest")!(env);
    });
    expect(approvals.value).toEqual([env]);
    expect(currentApproval.value).toEqual(env);
    expect(params.permissions.approvalBucketsRef.current.get(approvalKey(env))).toBe(
      bucketKey("project", "pinned-1"),
    );
    expect(params.routing.activeBucketRef.current).toBe(bucketKey("project", "pinned-4"));
    expect(approveCalls).toEqual([]);
  });

  test("a resolved request wins over an older in-flight snapshot, even without a live request", async () => {
    const read = deferred<ApprovalRequestEnvelope[]>();
    readApprovals = () => read.promise;
    hook = await renderHook(() => useHostSubscriptions(params));
    const shown = approval("shown");
    const missed = approval("missed");
    await act(async () => {
      listeners.get("onApprovalRequest")!(shown);
      listeners.get("onApprovalResolved")!({ requestId: shown.requestId, approved: true });
      listeners.get("onApprovalResolved")!({ requestId: missed.requestId, approved: false });
      read.resolve([shown, missed]);
      await flushMicrotasks();
    });
    expect(approvals.value).toEqual([]);
    expect(currentApproval.value).toBe(null);
    expect(params.permissions.approvalBucketsRef.current.size).toBe(0);
  });

  test("snapshot restoration shows a restored tool request and delivers ask_user once, answering neither", async () => {
    const read = deferred<ApprovalRequestEnvelope[]>();
    readApprovals = () => read.promise;
    const ownBucket = bucketKey("project", "pinned-1");
    userSettings = { permissionMode: "bypass" };
    hook = await renderHook(() => useHostSubscriptions(params));
    const write = approval("write");
    const ask = approval("question", "__ask_user__");
    await act(async () => {
      listeners.get("onApprovalRequest")!(write);
      listeners.get("onApprovalRequest")!(ask);
      read.resolve([write, ask]);
      await flushMicrotasks();
    });
    expect(approveCalls).toEqual([]);
    expect(approvals.value).toEqual([write]);
    expect(actions).toEqual([
      expect.objectContaining({
        type: "ask_user",
        bucket: ownBucket,
        engineSessionId: "pinned-1",
        requestId: "question",
        question: "Choose a target",
      }),
    ]);
  });

  test("a question republished without a deadline updates its card in place", async () => {
    readApprovals = async () => [];
    hook = await renderHook(() => useHostSubscriptions(params));
    const asked = approval("question", "__ask_user__");
    const dated: ApprovalRequestEnvelope = {
      ...asked,
      expiresAt: Date.now() + 120_000,
      request: { ...asked.request, args: { ...asked.request.args, keepWaitable: true } },
    };
    await act(async () => {
      listeners.get("onApprovalRequest")!(dated);
      await flushMicrotasks();
      listeners.get("onApprovalRequest")!(dated);
      await flushMicrotasks();
      listeners.get("onApprovalRequest")!(asked);
      await flushMicrotasks();
    });
    const questionActions = actions.filter(
      (action: any) => action.type === "ask_user" && action.requestId === "question",
    );
    expect(questionActions).toHaveLength(2);
    expect(questionActions[0]).toMatchObject({ keepWaitable: true, expiresAt: dated.expiresAt });
    expect(questionActions[1]).toMatchObject({ keepWaitable: false, expiresAt: undefined });
  });

  test("reload retires expired cards while retaining only authoritative pending questions", async () => {
    const read = deferred<ApprovalRequestEnvelope[]>();
    readApprovals = () => read.promise;
    const bucket = bucketKey("project", "pinned-1");
    const questions: AskUserMessage[] = [
      "external-approval-expired",
      "external-approval-live",
      "native-question",
    ].map((requestId) => ({
      kind: "ask_user",
      id: requestId,
      requestId,
      engineSessionId: "pinned-1",
      question: "Choose a target",
      multiSelect: false,
    }));
    questions.push({
      ...questions[0]!,
      id: "answered",
      requestId: "external-approval-answered",
      answer: "Original answer",
    });
    hook = await renderHook(() => {
      const [transcripts, dispatch] = useReducer(cardsReducer, {
        [bucket]: { messages: questions, activeGoal: null },
      });
      params.services.dispatchQuestion = dispatchCards = dispatch;
      params.routing.questionHoldersRef.current = transcripts;
      useHostSubscriptions(params);
    });
    expect(params.routing.questionHoldersRef.current[bucket]!.messages[0]).not.toHaveProperty(
      "answer",
    );
    await act(async () => {
      read.resolve([
        { ...approval("external-approval-live", "__ask_user__"), source: "external-runtime" },
      ]);
      await flushMicrotasks();
    });
    const messages = params.routing.questionHoldersRef.current[bucket]!.messages;
    expect(messages).toContainEqual(
      expect.objectContaining({
        requestId: "external-approval-expired",
        answer: "msg.ask.cancelled",
      }),
    );
    expect(
      messages.find(
        (message) => message.kind === "ask_user" && message.requestId === "external-approval-live",
      ),
    ).not.toHaveProperty("answer");
    expect(messages).toContainEqual(
      expect.objectContaining({ requestId: "native-question", answer: "msg.ask.cancelled" }),
    );
    expect(messages).toContainEqual(
      expect.objectContaining({
        requestId: "external-approval-answered",
        answer: "Original answer",
      }),
    );
    expect(approveCalls).toEqual([]);
  });

  test("a replaced card store gets back an earlier pending native question in its original session", async () => {
    const bucket = bucketKey("project", "pinned-1");
    hook = await renderHook(() => {
      const [transcripts, dispatch] = useReducer(cardsReducer, {});
      params.services.dispatchQuestion = dispatchCards = dispatch;
      params.routing.questionHoldersRef.current = transcripts;
      useHostSubscriptions(params);
    });
    const question = {
      ...approval("credential-decision", "__ask_user__"),
      expiresAt: Date.now() + 60_000,
    };
    await act(async () => {
      listeners.get("onApprovalRequest")!(question);
      await flushMicrotasks();
    });
    expect(params.routing.questionHoldersRef.current[bucket]!.messages).toHaveLength(1);
    for (let restore = 0; restore < 2; restore++) {
      await act(async () => {
        dispatchCards({ type: "hydrate", bucket, state: { messages: [] } });
        await flushMicrotasks();
      });
      expect(params.routing.questionHoldersRef.current[bucket]!.messages).toEqual([
        expect.objectContaining({
          kind: "ask_user",
          requestId: question.requestId,
          engineSessionId: question.sessionId,
          question: "Choose a target",
        }),
      ]);
    }
    expect(
      params.routing.questionHoldersRef.current[params.routing.activeBucketRef.current],
    ).toBeUndefined();
    expect(approveCalls).toEqual([]);
  });

  test("a native resolution on another device wins over a replaced card store and an older pending snapshot", async () => {
    const read = deferred<ApprovalRequestEnvelope[]>();
    readApprovals = () => read.promise;
    const bucket = bucketKey("project", "pinned-1");
    hook = await renderHook(() => {
      const [transcripts, dispatch] = useReducer(cardsReducer, {});
      params.services.dispatchQuestion = dispatchCards = dispatch;
      params.routing.questionHoldersRef.current = transcripts;
      useHostSubscriptions(params);
    });
    const question = approval("answered-on-phone", "__ask_user__");
    await act(async () => {
      listeners.get("onApprovalResolved")!({
        sessionId: question.sessionId,
        requestId: question.requestId,
        approved: true,
        answer: "Read only",
      });
      read.resolve([question]);
      await flushMicrotasks();
      const cached = {
        messages: [
          {
            kind: "ask_user" as const,
            id: "cached",
            requestId: question.requestId,
            engineSessionId: question.sessionId,
            question: "Choose a target",
            multiSelect: false,
          },
        ],
      };
      dispatchCards({ type: "hydrate", bucket, state: cached });
      await flushMicrotasks();
    });
    expect(params.routing.questionHoldersRef.current[bucket]!.messages).toEqual([
      expect.objectContaining({ requestId: question.requestId, answer: "Read only" }),
    ]);
    expect(approveCalls).toEqual([]);
  });

  test("an expired native deadline is not renewed by restoring its pending snapshot", async () => {
    const question = {
      ...approval("expired-credential", "__ask_user__"),
      expiresAt: Date.now() - 1,
    };
    readApprovals = async () => [question];
    const bucket = bucketKey("project", "pinned-1");
    hook = await renderHook(() => {
      const [transcripts, dispatch] = useReducer(cardsReducer, {});
      params.services.dispatchQuestion = dispatchCards = dispatch;
      params.routing.questionHoldersRef.current = transcripts;
      useHostSubscriptions(params);
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(params.routing.questionHoldersRef.current[bucket]?.messages ?? []).toEqual([]);
    expect(approveCalls).toEqual([]);
  });

  test("an ordinary tool request whose original deadline expired is neither shown nor answered", async () => {
    userSettings = { permissionMode: "bypass" };
    readApprovals = async () => [{ ...approval("expired-write"), expiresAt: Date.now() - 1 }];
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      await flushMicrotasks();
    });
    expect(approvals.value).toEqual([]);
    expect(approveCalls).toEqual([]);
  });

  test("a live native question retires at its absolute deadline without a resolution event", async () => {
    const bucket = bucketKey("project", "pinned-1");
    hook = await renderHook(() => {
      const [transcripts, dispatch] = useReducer(cardsReducer, {});
      params.services.dispatchQuestion = dispatchCards = dispatch;
      params.routing.questionHoldersRef.current = transcripts;
      useHostSubscriptions(params);
    });
    await act(async () => {
      listeners.get("onApprovalRequest")!({
        ...approval("deadline-without-notification", "__ask_user__"),
        expiresAt: Date.now() + 30,
      });
      await flushMicrotasks();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 70));
      await flushMicrotasks();
    });
    expect(params.routing.questionHoldersRef.current[bucket]!.messages).toEqual([
      expect.objectContaining({
        requestId: "deadline-without-notification",
        answer: "msg.ask.timedOut",
      }),
    ]);
    expect(approveCalls).toEqual([]);
  });

  test("a timeout still retires a card restored after the pending snapshot and resolution", async () => {
    const bucket = bucketKey("project", "pinned-1");
    hook = await renderHook(() => {
      const [transcripts, dispatch] = useReducer(cardsReducer, {});
      params.services.dispatchQuestion = dispatchCards = dispatch;
      params.routing.questionHoldersRef.current = transcripts;
      useHostSubscriptions(params);
    });
    await act(async () => {
      listeners.get("onApprovalResolved")!({
        requestId: "external-approval-timeout",
        sessionId: "pinned-1",
      });
      const cached = {
        messages: [
          {
            kind: "ask_user" as const,
            id: "old",
            requestId: "external-approval-timeout",
            question: "Old question",
            multiSelect: false,
          },
        ],
      };
      dispatchCards({ type: "hydrate", bucket, state: cached });
      await flushMicrotasks();
    });
    expect(params.routing.questionHoldersRef.current[bucket]!.messages).toContainEqual(
      expect.objectContaining({
        requestId: "external-approval-timeout",
        answer: "msg.ask.timedOut",
      }),
    );
  });

  test("an explicit Core expiry stays timed out after its card is restored", async () => {
    const bucket = bucketKey("project", "pinned-1");
    hook = await renderHook(() => {
      const [transcripts, dispatch] = useReducer(cardsReducer, {});
      params.services.dispatchQuestion = dispatchCards = dispatch;
      params.routing.questionHoldersRef.current = transcripts;
      useHostSubscriptions(params);
    });
    await act(async () => {
      listeners.get("onApprovalResolved")!({
        requestId: "native-expiry",
        sessionId: "pinned-1",
        approved: false,
        status: "expired",
      });
      const cached = {
        messages: [
          {
            kind: "ask_user" as const,
            id: "cached-native-expiry",
            requestId: "native-expiry",
            question: "Old question",
            multiSelect: false,
          },
        ],
      };
      dispatchCards({ type: "hydrate", bucket, state: cached });
      await flushMicrotasks();
    });
    expect(params.routing.questionHoldersRef.current[bucket]!.messages).toEqual([
      expect.objectContaining({ requestId: "native-expiry", answer: "msg.ask.timedOut" }),
    ]);
  });

  test("external resolution wins over stale replay while a newer live question remains pending", async () => {
    const read = deferred<ApprovalRequestEnvelope[]>();
    readApprovals = () => read.promise;
    const bucket = bucketKey("project", "pinned-1");
    hook = await renderHook(() => {
      const [transcripts, dispatch] = useReducer(cardsReducer, {});
      params.services.dispatchQuestion = dispatchCards = dispatch;
      params.routing.questionHoldersRef.current = transcripts;
      useHostSubscriptions(params);
    });
    const old = {
      ...approval("external-approval-old", "__ask_user__"),
      source: "external-runtime" as const,
    };
    const current = {
      ...approval("external-approval-new", "__ask_user__"),
      source: "external-runtime" as const,
    };
    await act(async () => {
      listeners.get("onApprovalRequest")!(old);
      listeners.get("onApprovalResolved")!({
        requestId: old.requestId,
        sessionId: old.sessionId,
        approved: false,
      });
      listeners.get("onApprovalRequest")!(current);
      read.resolve([old]);
      await flushMicrotasks();
    });
    const messages = params.routing.questionHoldersRef.current[bucket]!.messages;
    expect(messages).toContainEqual(
      expect.objectContaining({ requestId: old.requestId, answer: "msg.ask.cancelled" }),
    );
    expect(
      messages.find(
        (message) => message.kind === "ask_user" && message.requestId === current.requestId,
      ),
    ).not.toHaveProperty("answer");
    expect(messages).toHaveLength(2);
  });

  test("Core exit does not discard an external request in the in-flight recovery snapshot", async () => {
    const read = deferred<ApprovalRequestEnvelope[]>();
    readApprovals = () => read.promise;
    hook = await renderHook(() => useHostSubscriptions(params));
    const external = {
      ...approval("external-approval-survivor"),
      source: "external-runtime" as const,
    };
    await act(async () => {
      listeners.get("onAgentLifecycle")!({ type: "exited", code: null });
      read.resolve([approval("native-old"), external]);
      await flushMicrotasks();
    });
    expect(approvals.value).toEqual([external]);
  });

  test("legacy external questions at the request root retain their text and choices", async () => {
    hook = await renderHook(() => useHostSubscriptions(params));
    const legacy = {
      sessionId: "pinned-1",
      requestId: "legacy-question",
      request: {
        toolName: "__ask_user__",
        question: "Which date should the comparison start from?",
        header: "Date",
        options: [{ label: "This year", description: "Use January 1" }],
        multiSelect: true,
      },
    };
    await act(async () => {
      listeners.get("onApprovalRequest")!(legacy);
      await flushMicrotasks();
    });
    expect(actions).toContainEqual(
      expect.objectContaining({
        type: "ask_user",
        requestId: "legacy-question",
        question: legacy.request.question,
        header: "Date",
        options: legacy.request.options,
        multiSelect: true,
      }),
    );
    expect(approveCalls).toEqual([]);
  });

  test("canonical question fields override legacy fields and blank text uses the description", async () => {
    hook = await renderHook(() => useHostSubscriptions(params));
    const canonical = approval("canonical-question", "__ask_user__");
    Object.assign(canonical.request, {
      question: "Old question",
      options: [{ label: "Old", description: "Old choice" }],
    });
    (canonical.request.args as Record<string, unknown>).toolCallId = "call-canonical";
    const blank = approval("blank-question", "__ask_user__");
    blank.request.args = { question: " \n " };
    blank.request.description = "Please specify the comparison period";
    await act(async () => {
      listeners.get("onApprovalRequest")!(canonical);
      listeners.get("onApprovalRequest")!(blank);
      await flushMicrotasks();
    });
    expect(actions).toContainEqual(
      expect.objectContaining({
        type: "ask_user",
        requestId: "canonical-question",
        toolCallId: "call-canonical",
        question: "Choose a target",
        options: canonical.request.args.options,
      }),
    );
    expect(
      actions.find(
        (action) =>
          (action as { requestId?: string }).requestId === "blank-question" &&
          (action as { type?: string }).type === "ask_user",
      ),
    ).not.toHaveProperty("toolCallId");
    expect(actions).toContainEqual(
      expect.objectContaining({
        type: "ask_user",
        requestId: "blank-question",
        question: blank.request.description,
      }),
    );
    expect(approveCalls).toEqual([]);
  });

  test("answers nobody gave by hand are never marked as a person's", async () => {
    // A closed Quick Chat's late request is denied for it. Nothing else is answered.
    userSettings = { permissionMode: "bypass" };
    hook = await renderHook(() => useHostSubscriptions(params));
    const shown = approval("full-access");
    await act(async () => {
      listeners.get("onApprovalRequest")!({ ...approval("late"), sessionId: "qchat-closed" });
      listeners.get("onApprovalRequest")!(shown);
      await flushMicrotasks();
    });
    expect(approveCalls).toEqual([
      ["qchat-closed", "late", "deny", "quick chat is no longer active"],
    ]);
    expect(approvals.value).toEqual([shown]);
    // Only the object form carries the marker; none of these calls is one.
    expect(approveCalls.flat().some((arg) => typeof arg === "object")).toBe(false);
  });

  // B-19: what the interface shows for a Session is not what the turn runs
  // with. A request that reaches the window is for a person, whatever the
  // Session's setting, the project default or the user default say.
  const fullAccessEverywhere: Array<[string, () => void]> = [
    ["the user default", () => (userSettings = { permissionMode: "bypass" })],
    [
      "the Session's project default",
      () =>
        (readPermissionSettings = async () => ({
          permissions: { defaultMode: "bypassPermissions" },
        })),
    ],
    [
      "a background Session's default while another page is in front",
      () => {
        params.routing.activeBucketRef.current = "other-project::empty-draft";
        userSettings = { permissions: { defaultMode: "bypassPermissions" } };
      },
    ],
  ];
  for (const [where, arrange] of fullAccessEverywhere)
    test(`B-19: full access as ${where} never answers a request from the window`, async () => {
      arrange();
      hook = await renderHook(() => useHostSubscriptions(params));
      const env = approval();
      await act(async () => {
        listeners.get("onApprovalRequest")!(env);
        await flushMicrotasks();
      });
      // The window does not even look the settings up: they decide nothing here.
      expect(permissionReads).toEqual([]);
      expect(approveCalls).toEqual([]);
      expect(approvals.value).toEqual([env]);
    });

  test("B-19: a phone's full-access choice for the Session never answers a request from the window", async () => {
    hook = await renderHook(() => useHostSubscriptions(params));
    const env = { ...approval(), sessionId: "phone-session" };
    await act(async () => {
      listeners.get("onMobileSessionSettings")?.({
        sessionId: env.sessionId,
        permissionMode: "bypassPermissions",
      });
      listeners.get("onApprovalRequest")!(env);
      await flushMicrotasks();
    });
    expect(approveCalls).toEqual([]);
    expect(approvals.value).toEqual([env]);
  });

  test("B-19: a request restored from the Host snapshot is shown, not answered", async () => {
    userSettings = { permissionMode: "bypass" };
    const env = approval("restored");
    readApprovals = async () => [env];
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      await flushMicrotasks();
    });
    expect(approveCalls).toEqual([]);
    expect(approvals.value).toEqual([env]);
  });

  test("a live Quick Chat request is shown in its own conversation before its route table is populated", async () => {
    const sessionId = "qchat-cold-route";
    const bucket = `__quick_chat__::${sessionId}`;
    params.routing.quickChatSessionsRef.current = {
      quick: {
        key: "quick",
        ownerBucket: "project::pinned-1",
        tabId: "quick",
        sessionId,
        bucket,
        cwd: "/work/codeshell",
        sourceSessionId: "pinned-1",
        contextMode: "blank",
        status: "ready",
        creationNonce: "nonce",
      },
    };
    userSettings = { permissionMode: "bypass" };
    hook = await renderHook(() => useHostSubscriptions(params));
    const env = { ...approval(), sessionId };
    await act(async () => {
      listeners.get("onApprovalRequest")!(env);
      await flushMicrotasks();
    });
    expect(approveCalls).toEqual([]);
    expect(approvals.value).toEqual([env]);
    expect(params.permissions.approvalBucketsRef.current.get(approvalKey(env))).toBe(bucket);
  });

  test("an explicit mobile restriction is retained for its own session", async () => {
    const overrides = cell<Record<string, PermissionMode>>({});
    params.permissions.setPermissionOverrides = overrides.set;
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onMobileSessionSettings")!({
        sessionId: "pinned-1",
        permissionMode: "default",
      });
    });
    expect(overrides.value).toEqual({ [bucketKey("project", "pinned-1")]: "default" });
  });

  test("a Host-accepted mobile model becomes that session's Desktop model", async () => {
    const models = cell<Record<string, string>>({
      [bucketKey("project", "pinned-1")]: "openrouter-gpt",
      [bucketKey("project", "pinned-2")]: "deepseek",
    });
    const overrides = cell<Record<string, PermissionMode>>({});
    params.sessions.setModelOverrides = models.set;
    params.permissions.setPermissionOverrides = overrides.set;
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onMobileSessionSettings")!({
        sessionId: "pinned-1",
        modelKey: "codex/gpt-6.1-sol",
      });
    });
    expect(models.value).toEqual({
      [bucketKey("project", "pinned-1")]: "codex/gpt-6.1-sol",
      [bucketKey("project", "pinned-2")]: "deepseek",
    });
    // A model-only change must not reset the session's permission choice.
    expect(overrides.value).toEqual({});
  });

  test("mobile settings received before their bucket exists are all adopted with the session", async () => {
    const sessionId = "mobile-settings-before-adoption";
    const models = cell<Record<string, string>>({});
    const overrides = cell<Record<string, PermissionMode>>({});
    params.sessions.setModelOverrides = models.set;
    params.permissions.setPermissionOverrides = overrides.set;
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onMobileSessionSettings")!({ sessionId, permissionMode: "acceptEdits" });
      listeners.get("onMobileSessionSettings")!({ sessionId, modelKey: "codex/gpt-6.1-sol" });
      listeners.get("onMobileSession")!({ ...announcement(sessionId), permissionMode: "default" });
      await flushMicrotasks();
    });
    expect(overrides.value[bucketKey("project", sessionId)]).toBe("accept_edits");
    expect(models.value[bucketKey("project", sessionId)]).toBe("codex/gpt-6.1-sol");
  });

  test("a new mobile default is installed before adoption can publish the Desktop bypass default", async () => {
    const sessionId = "mobile-default";
    const bucket = bucketKey("project", sessionId);
    const foreground = bucketKey("project", "pinned-4");
    const overrides = cell<Record<string, PermissionMode>>({ [foreground]: "bypass" });
    userSettings = { permissionMode: "bypass" };
    params.permissions.setPermissionOverrides = overrides.set;
    const published: Array<PermissionMode | undefined> = [];
    params.sessions.setSessionIndices = (action) => {
      published.push(overrides.value[bucket]);
      indices.set(action);
    };
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onMobileSession")!({ ...announcement(sessionId), permissionMode: "default" });
      await flushMicrotasks();
    });
    expect(published).toEqual(["default"]);
    expect(overrides.value).toEqual({ [foreground]: "bypass", [bucket]: "default" });
    const request = { ...approval(), sessionId };
    await act(async () => {
      listeners.get("onApprovalRequest")!(request);
      await flushMicrotasks();
    });
    expect(approveCalls).toEqual([]);
    expect(approvals.value).toEqual([request]);
  });

  test("an explicit mobile mode received before its bucket exists survives first adoption", async () => {
    const sessionId = "mobile-before-adoption";
    const overrides = cell<Record<string, PermissionMode>>({});
    params.permissions.setPermissionOverrides = overrides.set;
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onMobileSessionSettings")!({ sessionId, permissionMode: "default" });
      listeners.get("onMobileSession")!({
        ...announcement(sessionId),
        permissionMode: "bypassPermissions",
      });
      await flushMicrotasks();
    });
    expect(overrides.value[bucketKey("project", sessionId)]).toBe("default");
  });

  test("the latest explicit mode during project lookup wins over the announcement", async () => {
    const sessionId = "mobile-during-adoption";
    const placement = deferred<unknown[]>();
    resolveCwds = () => placement.promise;
    const overrides = cell<Record<string, PermissionMode>>({});
    params.permissions.setPermissionOverrides = overrides.set;
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onMobileSession")!({ ...announcement(sessionId), permissionMode: "default" });
      listeners.get("onMobileSessionSettings")!({ sessionId, permissionMode: "bypassPermissions" });
      listeners.get("onMobileSessionSettings")!({ sessionId, permissionMode: "acceptEdits" });
      placement.resolve([{ projectId: "project", rootId: "root", created: false }]);
      await flushMicrotasks();
    });
    expect(overrides.value[bucketKey("project", sessionId)]).toBe("accept_edits");
  });

  test("a delayed duplicate announcement cannot overwrite a later explicit mobile choice", async () => {
    const sessionId = "mobile-duplicate-adoption";
    const first = deferred<unknown[]>();
    let lookups = 0;
    resolveCwds = () =>
      ++lookups === 1
        ? first.promise
        : Promise.resolve([{ projectId: "project", rootId: "root", created: false }]);
    const overrides = cell<Record<string, PermissionMode>>({});
    params.permissions.setPermissionOverrides = overrides.set;
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onMobileSession")!({
        ...announcement(sessionId),
        permissionMode: "bypassPermissions",
      });
      listeners.get("onMobileSession")!({ ...announcement(sessionId), permissionMode: "default" });
      await flushMicrotasks();
    });
    expect(overrides.value[bucketKey("project", sessionId)]).toBe("default");
    await act(async () => {
      listeners.get("onMobileSessionSettings")!({ sessionId, permissionMode: "acceptEdits" });
      first.resolve([{ projectId: "project", rootId: "root", created: false }]);
      await flushMicrotasks();
    });
    expect(overrides.value[bucketKey("project", sessionId)]).toBe("accept_edits");
  });

  test("existing Desktop sessions keep their choice while new explicit mobile events still apply", async () => {
    const sessionId = "pinned-1";
    const bucket = bucketKey("project", sessionId);
    const overrides = cell<Record<string, PermissionMode>>({ [bucket]: "bypass" });
    params.permissions.setPermissionOverrides = overrides.set;
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onMobileSession")!({ ...announcement(sessionId), permissionMode: "default" });
      await flushMicrotasks();
    });
    expect(overrides.value[bucket]).toBe("bypass");
    await act(async () => {
      listeners.get("onMobileSessionSettings")!({ sessionId, permissionMode: "acceptEdits" });
      listeners.get("onMobileSession")!({ ...announcement(sessionId), permissionMode: "default" });
      await flushMicrotasks();
    });
    expect(overrides.value[bucket]).toBe("accept_edits");
  });

  test("a resolved approval is not displayed", async () => {
    userSettings = { permissionMode: "bypass" };
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onApprovalRequest")!(approval());
      listeners.get("onApprovalResolved")!({ requestId: "approval-one", approved: false });
      await flushMicrotasks();
    });
    expect(approveCalls).toEqual([]);
    expect(approvals.value).toEqual([]);
  });

  test("a replacement worker's reused request id is shown again and never answered", async () => {
    userSettings = { permissionMode: "bypass" };
    hook = await renderHook(() => useHostSubscriptions(params));
    const env = approval("reused");
    await act(async () => {
      listeners.get("onApprovalRequest")!(env);
      listeners.get("onAgentLifecycle")!({ type: "exited", code: null });
      await flushMicrotasks();
      expect(approvals.value).toEqual([]);
      listeners.get("onApprovalRequest")!(env);
      await flushMicrotasks();
    });
    expect(approveCalls).toEqual([]);
    expect(approvals.value).toEqual([env]);
  });

  test("a language change keeps a shown approval without answering it", async () => {
    userSettings = { permissionMode: "bypass" };
    hook = await renderHook(() => useHostSubscriptions(params));
    const env = approval();
    await act(async () => {
      listeners.get("onApprovalRequest")!(env);
      await flushMicrotasks();
    });
    readApprovals = async () => [env];
    params.services.t = ((key: string) => `translated:${key}`) as any;
    await hook.rerender();
    await act(async () => {
      await flushMicrotasks();
    });
    expect(permissionReads).toEqual([]);
    expect(approveCalls).toEqual([]);
    expect(approvals.value).toEqual([env]);
  });

  test("asynchronous questions survive turn completion and resolve with the actual remote answer", async () => {
    const bucket = bucketKey("project", "pinned-1");
    params.routing.engineToBucketRef.current.set("pinned-1", bucket);
    params.services.dispatchQuestion = (action) => {
      actions.push(action);
      params.routing.questionHoldersRef.current = mainChatReducer(
        params.routing.questionHoldersRef.current as MainChatLocalMap,
        action,
      );
    };
    const question = approval("async-question", "__ask_user__");
    question.request.args = { ...question.request.args, asynchronous: true };
    readApprovals = async () => [question];
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onStreamEvent")!({
        sessionId: "pinned-1",
        event: { type: "turn_complete", reason: "completed" },
      });
      await flushMicrotasks();
    });
    const pending = params.routing.questionHoldersRef.current[bucket]?.messages.find(
      (message) => message.kind === "ask_user",
    );
    expect(pending).toMatchObject({
      requestId: "async-question",
      asynchronous: true,
      engineSessionId: "pinned-1",
    });
    expect(pending).not.toHaveProperty("answer");
    expect(approveCalls).toEqual([]);
    await act(async () => {
      listeners.get("onApprovalResolved")!({
        requestId: "async-question",
        sessionId: "pinned-1",
        approved: true,
        answer: "Read only",
      });
      await flushMicrotasks();
    });
    expect(params.routing.questionHoldersRef.current[bucket]?.messages).toContainEqual(
      expect.objectContaining({ requestId: "async-question", answer: "Read only" }),
    );
  });

  test("an answer arriving before React commits the question resolves its originating card", async () => {
    const bucket = bucketKey("project", "pinned-1");
    params.routing.engineToBucketRef.current.set("pinned-1", bucket);
    hook = await renderHook(() => {
      const [transcripts, dispatch] = useReducer(cardsReducer, {});
      params.services.dispatchQuestion = dispatchCards = dispatch;
      params.routing.questionHoldersRef.current = transcripts;
      useHostSubscriptions(params);
    });
    const question = approval("fast-answer", "__ask_user__");
    question.request.args = { ...question.request.args, asynchronous: true };
    await act(async () => {
      listeners.get("onApprovalRequest")!(question);
      // The request dispatch is queued and no card exists in the card store yet.
      expect(params.routing.questionHoldersRef.current[bucket]).toBeUndefined();
      listeners.get("onApprovalResolved")!({
        requestId: question.requestId,
        sessionId: "pinned-1",
        approved: true,
        answer: "Read only",
      });
      await flushMicrotasks();
    });
    expect(params.routing.questionHoldersRef.current[bucket]?.messages).toContainEqual(
      expect.objectContaining({ requestId: "fast-answer", answer: "Read only" }),
    );
    expect(
      params.routing.questionHoldersRef.current[params.routing.activeBucketRef.current],
    ).toBeUndefined();
  });

  test("worker exit invalidates an in-flight snapshot and permits current worker request ids", async () => {
    const read = deferred<ApprovalRequestEnvelope[]>();
    readApprovals = () => read.promise;
    userSettings = { permissionMode: "bypass" };
    hook = await renderHook(() => useHostSubscriptions(params));
    const reused = approval("reused");
    await act(async () => {
      listeners.get("onApprovalRequest")!(reused);
      listeners.get("onAgentLifecycle")!({ type: "exited", code: null });
      read.resolve([approval("old-worker")]);
      await flushMicrotasks();
      listeners.get("onApprovalRequest")!(reused);
    });
    // The old worker's snapshot is gone; the current worker's request waits for a person.
    expect(approveCalls).toEqual([]);
    expect(approvals.value).toEqual([reused]);
  });

  test("an unmounted renderer ignores a late approval snapshot", async () => {
    const read = deferred<ApprovalRequestEnvelope[]>();
    readApprovals = () => read.promise;
    hook = await renderHook(() => useHostSubscriptions(params));
    await hook.unmount();
    hook = undefined;
    read.resolve([approval()]);
    await flushMicrotasks();
    expect(approvals.value).toEqual([]);
  });

  test("a dead Core worker retires its visible approvals but preserves external runtime prompts", async () => {
    hook = await renderHook(() => useHostSubscriptions(params));
    const native = approval("native");
    const external: ApprovalRequestEnvelope = {
      ...approval("external"),
      source: "external-runtime",
    };
    await act(async () => {
      listeners.get("onApprovalRequest")!(native);
      listeners.get("onApprovalRequest")!(external);
      await flushMicrotasks();
      expect(currentApproval.value?.requestId).toBe("native");
      listeners.get("onAgentLifecycle")!({ type: "exited", code: null });
    });
    expect(approvals.value).toEqual([external]);
    expect(currentApproval.value).toEqual(external);
    expect([...params.permissions.approvalBucketsRef.current.keys()]).toEqual([
      approvalKey(external),
    ]);
    await act(async () => {
      listeners.get("onApprovalRequest")!(external);
      listeners.get("onApprovalRequest")!(native);
    });
    expect(approvals.value).toEqual([external, native]);
  });

  test("reveals a new Session immediately without changing the active conversation", async () => {
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onPetDelegationSession")!(announcement("delegated"));
      await flushMicrotasks();
    });

    expect([...collapsed.value]).toEqual(["unrelated"]);
    expect(revealed.value.project).toBe("delegated");
    expect(indices.value.project!.activeSessionId).toBe("pinned-4");
    expect(params.routing.activeBucketRef.current).toBe(bucketKey("project", "pinned-4"));
    const visible = compactSidebarSessions(
      sortSidebarSessions(indices.value.project!.sessions),
      "pinned-4",
      false,
      5,
      undefined,
      revealed.value.project,
    );
    expect(visible.map((session) => session.id)).toEqual([
      "pinned-0",
      "pinned-1",
      "pinned-2",
      "pinned-4",
      "delegated",
    ]);
    const bucket = bucketKey("project", "delegated");
    expect(busy.has(bucket)).toBe(true);
    expect(params.routing.engineToBucketRef.current.get("delegated")).toBe(bucket);
    expect(params.routing.sessionIndicesRef.current).toEqual(indices.value);
    // The prompt is the Session's own user item; nothing is folded locally.
    expect(actions).toEqual([]);
  });

  test("a slower earlier announcement cannot hide the most recently delegated Session", async () => {
    const first = deferred<unknown[]>();
    let calls = 0;
    resolveCwds = () =>
      ++calls === 1
        ? first.promise
        : Promise.resolve([{ projectId: "project", rootId: "root", created: false }]);
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onPetDelegationSession")!(announcement("older"));
      listeners.get("onPetDelegationSession")!(announcement("newer"));
      await flushMicrotasks();
    });
    expect(revealed.value.project).toBe("newer");
    await act(async () => {
      first.resolve([{ projectId: "project", rootId: "root", created: false }]);
      await flushMicrotasks();
    });
    expect(revealed.value.project).toBe("newer");
    expect(indices.value.project!.sessions.map((session) => session.id)).toEqual(
      expect.arrayContaining(["older", "newer"]),
    );
    expect(params.routing.sessionIndicesRef.current).toEqual(indices.value);
  });

  test.each(["turn_complete", "error"])(
    "late stopped-run %s preserves successor busy",
    async (oldTerminal) => {
      const bucket = bucketKey("project", "pinned-4");
      params.routing.engineToBucketRef.current.set("engine", bucket);
      hook = await renderHook(() => useHostSubscriptions(params));
      const send = (event: Record<string, unknown>) =>
        listeners.get("onStreamEvent")!({ sessionId: "engine", event: event as never });
      const oldEnd = {
        type: oldTerminal,
        reason: "aborted_streaming",
        error: "aborted",
        runId: "old-run",
        clientMessageId: "old-input",
      };
      await act(async () => {
        send({ type: "session_started", sessionId: "engine", runId: "old-run" });
        send({ type: "session_started", sessionId: "engine", runId: "new-run" });
        send({ type: "text_delta", text: "new partial", runId: "new-run" });
        send(oldEnd);
        await flushMicrotasks();
      });
      expect(busy.has(bucket)).toBe(true);
      await act(async () => {
        send(oldEnd);
        await flushMicrotasks();
      });
      expect(busy.has(bucket)).toBe(true);
      await act(async () => {
        send({ type: "turn_complete", reason: "completed", runId: "new-run" });
        await flushMicrotasks();
      });
      expect(busy.has(bucket)).toBe(false);
      expect(actions).toEqual([]);
    },
  );

  test("a fast phone follow-up stays idle when its announcement arrives last", async () => {
    const id = "pinned-1";
    const bucket = bucketKey("project", id);
    params.routing.engineToBucketRef.current.set(id, bucket);
    hook = await renderHook(() => useHostSubscriptions(params));
    const meta = announcement(id);
    const run = { runId: "native-run", clientMessageId: meta.clientMessageId };
    await act(async () => {
      const send = (event: unknown) => listeners.get("onStreamEvent")!({ sessionId: id, event });
      send({
        type: "session_user_message",
        text: meta.prompt,
        clientMessageId: meta.clientMessageId,
      });
      send({ ...run, type: "session_started", sessionId: id, promptTokens: 0 });
      send({ ...run, type: "stream_request_start", turnNumber: 1, messageId: "phone-answer" });
      send({ ...run, type: "text_delta", text: "Reply from phone" });
      send({ ...run, type: "turn_complete", reason: "completed" });
      listeners.get("onMobileSession")!(meta);
      await flushMicrotasks();
    });
    // The reply is the Session's own history; nothing is folded locally.
    expect(actions).toEqual([]);
    expect(busy.has(bucket)).toBe(false);
  });

  test("a Mimi delegation announced after its mirrored run completed stays idle", async () => {
    const id = "pinned-2";
    const bucket = bucketKey("project", id);
    params.routing.engineToBucketRef.current.set(id, bucket);
    hook = await renderHook(() => {
      const [transcripts, dispatch] = useReducer(cardsReducer, {});
      params.services.dispatchQuestion = dispatchCards = dispatch;
      params.routing.questionHoldersRef.current = transcripts;
      useHostSubscriptions(params);
    });
    const send = (event: unknown) => listeners.get("onStreamEvent")!({ sessionId: id, event });
    // Each delegation into the reused Session is announced only after Host
    // acceptance, on a different channel from its mirrored output.
    for (const turn of ["first", "second"]) {
      const meta = { ...announcement(id), clientMessageId: `pet-delegation:${turn}` };
      const run = { runId: `run-${turn}`, clientMessageId: meta.clientMessageId };
      await act(async () => {
        send({ type: "session_user_message", text: meta.prompt, ...run });
        send({ ...run, type: "session_started", sessionId: id, promptTokens: 0 });
        send({ ...run, type: "text_delta", text: `Reply ${turn}` });
        send({ ...run, type: "turn_complete", reason: "completed" });
        listeners.get("onPetDelegationSession")!(meta);
        await flushMicrotasks();
      });
      expect(busy.has(bucket)).toBe(false);
    }
  });

  test("preserves a delegated run that starts and finishes before its sidebar placement resolves", async () => {
    const placement = deferred<unknown[]>();
    resolveCwds = () => placement.promise;
    const activeBucket = params.routing.activeBucketRef.current;
    params.routing.runningBucketRef.current = activeBucket;
    busy.add(activeBucket);
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onStreamEvent")!({
        sessionId: "delegated",
        seq: 1,
        event: { type: "session_started", sessionId: "delegated" },
      });
      listeners.get("onPetDelegationSession")!(announcement("delegated"));
      listeners.get("onStreamEvent")!({
        sessionId: "delegated",
        seq: 2,
        event: { type: "text_delta", text: "The document is ready." },
      });
      listeners.get("onStreamEvent")!({
        sessionId: "delegated",
        seq: 3,
        event: { type: "turn_complete" },
      });
      await flushMicrotasks();
    });
    expect(busy.has(activeBucket)).toBe(true);
    expect(params.routing.runningBucketRef.current).toBe(activeBucket);
    expect(actions).toEqual([]);

    await act(async () => {
      placement.resolve([{ projectId: "project", rootId: "root", created: false }]);
      await flushMicrotasks();
    });
    const bucket = bucketKey("project", "delegated");
    expect(revealed.value.project).toBe("delegated");
    expect(busy.has(bucket)).toBe(false);
    expect(busy.has(activeBucket)).toBe(true);
    expect(actions).toEqual([]);
  });

  test("reuses the existing local no-project Session identity", async () => {
    saveSessionIndex(null, {
      sessions: [
        {
          id: "local",
          engineSessionId: "delegated",
          title: "Saved title",
          createdAt: 1,
          updatedAt: 1,
          pinned: true,
        },
      ],
      activeSessionId: "local",
    });
    resolveCwds = async () => {
      throw new Error("Existing Sessions do not need cwd resolution");
    };
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      listeners.get("onPetDelegationSession")!({ ...announcement("delegated"), cwd: "/no-repo" });
      await flushMicrotasks();
    });
    expect(loadSessionIndex(null).sessions).toHaveLength(1);
    expect(revealed.value[NO_REPO_KEY]).toBe("local");
    expect(params.routing.engineToBucketRef.current.get("delegated")).toBe(
      bucketKey(null, "local"),
    );
    expect(loadSessionIndex(null).sessions[0]).toMatchObject({
      id: "local",
      title: "Saved title",
      pinned: true,
    });
  });

  test("retains startup and completion when the unbound event buffer reaches its limit", async () => {
    hook = await renderHook(() => useHostSubscriptions(params));
    await act(async () => {
      const stream = listeners.get("onStreamEvent")!;
      stream({
        sessionId: "delegated",
        event: { type: "session_started", sessionId: "delegated" },
      });
      for (let index = 0; index < 2_050; index++) {
        stream({ sessionId: "delegated", event: { type: "text_delta", text: "x" } });
      }
      stream({ sessionId: "delegated", event: { type: "turn_complete" } });
      listeners.get("onPetDelegationSession")!(announcement("delegated"));
      await flushMicrotasks();
    });
    expect(busy.has(bucketKey("project", "delegated"))).toBe(false);
    expect(actions).toEqual([]);
  });

  describe("two sessions reusing one request id", () => {
    const inSession = (
      session: string,
      requestId = "shared",
      toolName = "Write",
    ): ApprovalRequestEnvelope => ({ ...approval(requestId, toolName), sessionId: session });
    const bucketA = bucketKey("project", "pinned-1");
    const bucketB = bucketKey("project", "pinned-2");
    const keys = () =>
      approvals.value.map((row) => `${row.sessionId ?? "-"}/${row.requestId}`).sort();
    const routeKeys = () => [...params.permissions.approvalBucketsRef.current.keys()].sort();
    const keyOf = (session: string | null, requestId = "shared") =>
      JSON.stringify([session, requestId]);
    const request = (env: ApprovalRequestEnvelope) => listeners.get("onApprovalRequest")!(env);
    const resolve = (env: ApprovalResolvedEnvelope) => listeners.get("onApprovalResolved")!(env);

    test("both stay pending, each on its own route, and a repeat in one session is shown once", async () => {
      hook = await renderHook(() => useHostSubscriptions(params));
      await act(async () => {
        request(inSession("pinned-1"));
        request(inSession("pinned-2"));
        request(inSession("pinned-1"));
        await flushMicrotasks();
      });
      expect(keys()).toEqual(["pinned-1/shared", "pinned-2/shared"]);
      expect(params.permissions.approvalBucketsRef.current.get(keyOf("pinned-1"))).toBe(bucketA);
      expect(params.permissions.approvalBucketsRef.current.get(keyOf("pinned-2"))).toBe(bucketB);
      expect(approveCalls).toEqual([]);
    });

    test.each([
      ["in arrival order", ["pinned-1", "pinned-2"]],
      ["in reverse order", ["pinned-2", "pinned-1"]],
    ])("a decision in one session leaves the other pending, %s", async (_label, order) => {
      hook = await renderHook(() => useHostSubscriptions(params));
      await act(async () => {
        for (const session of order) request(inSession(session));
        await flushMicrotasks();
      });
      await act(async () => {
        resolve({ sessionId: "pinned-2", requestId: "shared", approved: true });
        await flushMicrotasks();
      });
      expect(keys()).toEqual(["pinned-1/shared"]);
      expect(currentApproval.value?.sessionId).toBe("pinned-1");
      expect(routeKeys()).toEqual([keyOf("pinned-1")]);
    });

    test("one session's deadline expires only its own request", async () => {
      hook = await renderHook(() => useHostSubscriptions(params));
      await act(async () => {
        request({ ...inSession("pinned-1"), expiresAt: Date.now() + 30 });
        request(inSession("pinned-2"));
        await flushMicrotasks();
      });
      await act(async () => {
        await new Promise((done) => setTimeout(done, 70));
        await flushMicrotasks();
      });
      expect(keys()).toEqual(["pinned-2/shared"]);
      expect(routeKeys()).toEqual([keyOf("pinned-2")]);
    });

    test("a reconnect snapshot keeps the session it lists and retires only the one it dropped", async () => {
      let status!: (status: "ready" | "reconnecting") => void;
      window.codeshell.onDesktopHostStatus = (cb) => {
        status = cb;
        cb("ready");
        return () => {};
      };
      readApprovals = async () => [inSession("pinned-1"), inSession("pinned-2")];
      hook = await renderHook(() => useHostSubscriptions(params));
      await act(flushMicrotasks);
      expect(keys()).toEqual(["pinned-1/shared", "pinned-2/shared"]);
      readApprovals = async () => [inSession("pinned-2")];
      await act(async () => {
        status("reconnecting");
        status("ready");
        await flushMicrotasks();
      });
      expect(keys()).toEqual(["pinned-2/shared"]);
      expect(routeKeys()).toEqual([keyOf("pinned-2")]);
    });

    test("a resolution naming one session during an in-flight snapshot does not hold back the other", async () => {
      const read = deferred<ApprovalRequestEnvelope[]>();
      readApprovals = () => read.promise;
      hook = await renderHook(() => useHostSubscriptions(params));
      await act(async () => {
        request(inSession("pinned-1"));
        resolve({ sessionId: "pinned-1", requestId: "shared", approved: false });
        read.resolve([inSession("pinned-1"), inSession("pinned-2")]);
        await flushMicrotasks();
      });
      expect(keys()).toEqual(["pinned-2/shared"]);
      expect(routeKeys()).toEqual([keyOf("pinned-2")]);
    });

    test("one session's request arriving live during an in-flight snapshot that predates it is kept", async () => {
      const read = deferred<ApprovalRequestEnvelope[]>();
      readApprovals = () => read.promise;
      hook = await renderHook(() => useHostSubscriptions(params));
      await act(async () => {
        request(inSession("pinned-2"));
        read.resolve([inSession("pinned-1")]);
        await flushMicrotasks();
      });
      expect(keys()).toEqual(["pinned-1/shared", "pinned-2/shared"]);
      await act(async () => {
        resolve({ sessionId: "pinned-1", requestId: "shared", approved: true });
        await flushMicrotasks();
      });
      expect(keys()).toEqual(["pinned-2/shared"]);
    });

    test("an external resolution that arrives first blocks only its own session's late request", async () => {
      hook = await renderHook(() => useHostSubscriptions(params));
      const external = (session: string): ApprovalRequestEnvelope => ({
        ...inSession(session, "external-approval-shared"),
        source: "external-runtime",
      });
      await act(async () => {
        resolve({ sessionId: "pinned-1", requestId: "external-approval-shared", approved: false });
        request(external("pinned-1"));
        request(external("pinned-2"));
        await flushMicrotasks();
      });
      expect(keys()).toEqual(["pinned-2/external-approval-shared"]);
    });

    test("an older resolution without a session still retires its only match", async () => {
      hook = await renderHook(() => useHostSubscriptions(params));
      await act(async () => {
        request(inSession("pinned-1", "only"));
        request(inSession("pinned-2"));
        await flushMicrotasks();
      });
      await act(async () => {
        resolve({ requestId: "only", approved: true });
        await flushMicrotasks();
      });
      expect(keys()).toEqual(["pinned-2/shared"]);
    });

    test("an older resolution without a session never guesses between two; the Host's list decides", async () => {
      let reads = 0;
      readApprovals = async () => {
        reads++;
        return reads === 1 ? [] : [inSession("pinned-2")];
      };
      hook = await renderHook(() => useHostSubscriptions(params));
      await act(async () => {
        request(inSession("pinned-1"));
        request(inSession("pinned-2"));
        await flushMicrotasks();
      });
      const reread = deferred<ApprovalRequestEnvelope[]>();
      readApprovals = () => {
        reads++;
        return reread.promise;
      };
      await act(async () => {
        resolve({ requestId: "shared", approved: true });
        await flushMicrotasks();
      });
      // Nothing is settled on a guess while the Host is asked.
      expect(keys()).toEqual(["pinned-1/shared", "pinned-2/shared"]);
      expect(reads).toBe(2);
      await act(async () => {
        reread.resolve([inSession("pinned-2")]);
        await flushMicrotasks();
      });
      expect(keys()).toEqual(["pinned-2/shared"]);
      expect(routeKeys()).toEqual([keyOf("pinned-2")]);
      expect(approveCalls).toEqual([]);
    });

    test("a Core worker exit retires its own request and keeps an external runtime's with the same id", async () => {
      hook = await renderHook(() => useHostSubscriptions(params));
      const external: ApprovalRequestEnvelope = {
        ...inSession("pinned-2"),
        source: "external-runtime",
      };
      await act(async () => {
        request(inSession("pinned-1"));
        request(external);
        await flushMicrotasks();
        listeners.get("onAgentLifecycle")!({ type: "exited", code: null, sessionIds: [] });
        await flushMicrotasks();
      });
      expect(approvals.value).toEqual([external]);
      expect(routeKeys()).toEqual([keyOf("pinned-2")]);
    });

    test("answering one session's question leaves the other session's question open", async () => {
      hook = await renderHook(() => useHostSubscriptions(params));
      await act(async () => {
        request(inSession("pinned-1", "question", "__ask_user__"));
        request(inSession("pinned-2", "question", "__ask_user__"));
        await flushMicrotasks();
      });
      expect(
        actions.filter((action) => action.type === "ask_user").map((action) => action.bucket),
      ).toEqual([bucketA, bucketB]);
      await act(async () => {
        resolve({ sessionId: "pinned-2", requestId: "question", answer: "Main" });
        await flushMicrotasks();
      });
      expect(actions.filter((action) => action.type === "ask_user_answered")).toEqual([
        { type: "ask_user_answered", bucket: bucketB, requestId: "question", answer: "Main" },
      ]);
    });
  });

  describe("questions waiting for a person", () => {
    const ask = (
      session: string,
      requestId: string,
      expiresAt?: number,
    ): ApprovalRequestEnvelope => ({
      ...approval(requestId, "__ask_user__"),
      sessionId: session,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    });
    let published: ReturnType<typeof cell<PendingQuestion[]>>;
    const rows = () =>
      published.value.map((row) => `${row.sessionId ?? "-"}/${row.requestId}@${row.bucket}`);
    const mount = async () => {
      published = cell<PendingQuestion[]>([]);
      params.permissions.setPendingQuestions = published.set;
      hook = await renderHook(() => {
        const [transcripts, dispatch] = useReducer(cardsReducer, {});
        params.services.dispatchQuestion = dispatchCards = dispatch;
        params.routing.questionHoldersRef.current = transcripts;
        useHostSubscriptions(params);
        return dispatch;
      });
    };

    test("a cold read lists the Host's pending questions, never its approvals", async () => {
      readApprovals = async () => [ask("pinned-1", "cold"), approval("tool")];
      await mount();
      await act(flushMicrotasks);
      expect(rows()).toEqual([`pinned-1/cold@${bucketKey("project", "pinned-1")}`]);
      expect(published.value[0]).toMatchObject({
        key: approvalKey(ask("pinned-1", "cold")),
        question: "Choose a target",
      });
    });

    test("a live question is listed while the first snapshot is still in flight", async () => {
      const read = deferred<ApprovalRequestEnvelope[]>();
      readApprovals = () => read.promise;
      await mount();
      await act(async () => {
        listeners.get("onApprovalRequest")!(ask("pinned-1", "live"));
        await flushMicrotasks();
      });
      expect(rows()).toEqual([`pinned-1/live@${bucketKey("project", "pinned-1")}`]);
      await act(async () => {
        read.resolve([ask("pinned-1", "live")]);
        await flushMicrotasks();
      });
      expect(rows()).toEqual([`pinned-1/live@${bucketKey("project", "pinned-1")}`]);
    });

    test("two sessions' questions with one id are listed apart, and an answer elsewhere removes only its own", async () => {
      await mount();
      await act(async () => {
        listeners.get("onApprovalRequest")!(ask("pinned-1", "shared"));
        listeners.get("onApprovalRequest")!(ask("pinned-2", "shared"));
        listeners.get("onApprovalRequest")!(ask("pinned-2", "shared"));
        await flushMicrotasks();
      });
      expect(rows()).toEqual([
        `pinned-1/shared@${bucketKey("project", "pinned-1")}`,
        `pinned-2/shared@${bucketKey("project", "pinned-2")}`,
      ]);
      await act(async () => {
        listeners.get("onApprovalResolved")!({
          sessionId: "pinned-2",
          requestId: "shared",
          answer: "from the phone",
        });
        await flushMicrotasks();
      });
      expect(rows()).toEqual([`pinned-1/shared@${bucketKey("project", "pinned-1")}`]);
    });

    test("a question leaves the list at its deadline without any event", async () => {
      await mount();
      await act(async () => {
        listeners.get("onApprovalRequest")!(ask("pinned-1", "soon", Date.now() + 30));
        listeners.get("onApprovalRequest")!(ask("pinned-2", "later"));
        await flushMicrotasks();
      });
      expect(published.value.map((row) => row.requestId)).toEqual(["soon", "later"]);
      await act(async () => {
        await new Promise((done) => setTimeout(done, 70));
        await flushMicrotasks();
      });
      expect(published.value.map((row) => row.requestId)).toEqual(["later"]);
    });

    test("a question answered on its own card is no longer listed while its resolution is on the way", async () => {
      await mount();
      await act(async () => {
        listeners.get("onApprovalRequest")!(ask("pinned-1", "mine"));
        await flushMicrotasks();
      });
      expect(rows()).toHaveLength(1);
      await act(async () => {
        hook!.result.current({
          type: "ask_user_answered",
          bucket: bucketKey("project", "pinned-1"),
          requestId: "mine",
          answer: "yes",
        });
        await flushMicrotasks();
      });
      expect(rows()).toEqual([]);
    });
  });
});

describe("serverResolvedQuestionLabel", () => {
  const t = ((key: string, params?: Record<string, string>) =>
    params?.label ? `${key}:${params.label}` : key) as unknown as TFunction;
  const expired = { requestId: "q", status: "expired" } as ApprovalResolvedEnvelope;
  test("names the default a timed-out model question took", () => {
    expect(
      serverResolvedQuestionLabel(
        { bucket: "b", skippable: true, timeoutDefault: "对照审阅页" },
        expired,
        t,
      ),
    ).toBe("msg.ask.timedOutChose:对照审阅页");
    expect(serverResolvedQuestionLabel({ bucket: "b", skippable: true }, expired, t)).toBe(
      "msg.ask.timedOutSkipped",
    );
  });
  test("permission prompts and cancellations keep their existing labels", () => {
    expect(serverResolvedQuestionLabel({ bucket: "b" }, expired, t)).toBe("msg.ask.timedOut");
    expect(
      serverResolvedQuestionLabel(
        { bucket: "b", skippable: true },
        { requestId: "q", status: "cancelled", approved: false } as ApprovalResolvedEnvelope,
        t,
      ),
    ).toBe("msg.ask.cancelled");
  });
});
