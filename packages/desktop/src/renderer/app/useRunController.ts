import { useHeldRecoveryInputs, type RecoveryHeldInput } from "./useHeldRecoveryInputs";
import { DecisionHandledError, decisionError } from "../approvals/decisionHandled";
import { isSessionOperationUnsupported } from "@cjhyy/code-shell-session-client";
import { useWorkQueue } from "./useWorkQueue";
import type { GoalExtendOpts } from "../messages/GoalProgressView";
import { extendGoalRun, guideTarget, offerWork, stopWork, withdrawWork } from "./sessionControls";
import { acceptedTurn, followAcceptedTurn, untilTurnEnds } from "./acceptedTurns";
import { workbenchDirectory } from "../workbenchDirectory";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { acceptedTurnId, reportRunResult } from "./workbenchResult";
import {
  readHandoff,
  readRetry,
  stageWorkbenchInput,
  workbenchOptions,
  workbenchGoalVersion,
  markSent,
  settleInput,
} from "./workbenchInput";
import { captureWorkbenchPort, workbenchClient } from "../session-connection";
import { playThemeSound } from "../theme-audio";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";

import { compactOutcomeMessage } from "../chat/compactFeedback";
import {
  holdsWorkbenchRoute,
  pendingDesktopModelChoice,
  noteDesktopModelChoice,
  type WorkbenchModelRoute,
} from "./sessionModelRoute";
import { titleFromWire } from "../chat/attachments";

import type { PermissionMode } from "../chat/PermissionPill";
import {
  bucketKey,
  migrateBucketOverride,
  projectBucketSegment as projectBucketSegmentFor,
  type SessionIndex,
} from "../transcripts";
import {
  canSteerQueuedItem,
  clearQueuedInput,
  enqueueQueuedInput,
  removeQueuedInputById,
  setQueuedInputUnconfirmed,
  type QueuedInputState,
  type QueuedItem,
} from "../queuedInput";
import { goalReplyKey } from "@cjhyy/code-shell-core/browser/session";
import { readRunDelivery } from "../../shared/agent-delivery";
import { goalQuestionOf } from "../goalClock";
import { resolveStopBucket } from "../stopRouting";
import { runAfterModelSwitch } from "../modelSwitchRun";
import {
  isQuickChatBucket,
  quickChatSessionIdFromBucket,
  type QuickChatSessionRef,
} from "../quickChatSession";
import { parsePanelBucket } from "./appUtils";
import { quickChatRunId } from "./quickChatPanelView";
import type { ApprovalState } from "../types";
import type { MainChatAction, MainChatLocalMap } from "./mainChatLocal";
import { timePhase } from "../perf";
import type { TrackedProject } from "../projects";
import type { ViewMode, ViewState } from "../view";
import type { ApproveChoice, ApprovePathScope } from "../approvals/approvalDecision";
import { mirrorApproval } from "../approvals/mirrorApproval";
import { approvalKey } from "../approvals/approvalRecords";
import type { ApprovalRequestEnvelope, InputAttachmentMeta } from "../../preload/types";
import { useToast } from "../ui/ToastProvider";
import { useT } from "../i18n/I18nProvider";

export type { RecoveryHeldInput } from "./useHeldRecoveryInputs";

interface Params {
  shell: {
    t: ReturnType<typeof useT>["t"];
    lang: ReturnType<typeof useT>["lang"];
    toast: ReturnType<typeof useToast>;
    setView: Dispatch<SetStateAction<ViewState>>;
  };
  session: {
    activeProjectId: string | null;
    activeSessionId: string | null;
    activeBucket: string;
    projects: TrackedProject[];
    sessionIndices: Record<string, SessionIndex>;

    ensureActiveSession: (projectId: string | null) => string;
  };
  preferences: {
    compactAvailable?: boolean;
    pendingPermissions?: MutableRefObject<Map<string, symbol>>;
    permissionOverrides: Record<string, PermissionMode>;
    setPermissionOverrides: Dispatch<SetStateAction<Record<string, PermissionMode>>>;
    goalOverrides: Record<string, boolean>;
    setGoalOverrides: Dispatch<SetStateAction<Record<string, boolean>>>;
    modelOverrides: Record<string, string>;
    setModelOverrides: Dispatch<SetStateAction<Record<string, string>>>;
    workbenchModelRoute: (bucket: string) => WorkbenchModelRoute;
    sessionModelError?: string;
    externalHandoffPending: boolean;
  };
  runtime: {
    setBusyForKey: (key: string, value: boolean) => void;
    runningBucketRef: MutableRefObject<string | null>;
    engineToBucketRef: MutableRefObject<Map<string, string>>;
    noRepoCwdRef: MutableRefObject<string | null>;
    quickChatSessionsRef: MutableRefObject<Record<string, QuickChatSessionRef>>;
    queuedInputs: QueuedInputState;
    setQueuedInputs: Dispatch<SetStateAction<QueuedInputState>>;
    busy: boolean;
    busyKeys: Set<string>;
    steeredIdsRef: MutableRefObject<Set<string>>;
    injectedSteerIdsRef: MutableRefObject<Set<string>>;
    queuedSeqRef: MutableRefObject<number>;
    busySinceRef: MutableRefObject<Map<string, number>>;
    compactingBucketsRef: MutableRefObject<Set<string>>;
    setCompactingBuckets: Dispatch<SetStateAction<Set<string>>>;
  };
  transcript: {
    /** Local state: question cards and the Goal control read. */
    mainChat: MainChatLocalMap;
    mainChatRef: MutableRefObject<MainChatLocalMap>;
    dispatchMain: Dispatch<MainChatAction>;
  };
  approvals: {
    approval: ApprovalState;
    approvalQueue: ApprovalRequestEnvelope[];
    setApprovalQueue: Dispatch<SetStateAction<ApprovalRequestEnvelope[]>>;
    setApproval: Dispatch<SetStateAction<ApprovalState>>;
    approvalBucketsRef: MutableRefObject<Map<string, string>>;
  };
}

/** Owns send/quick-chat/queue/steer/stop/compact and approval decisions. */
export function useRunController({
  shell,
  session,
  preferences,
  runtime,
  transcript,
  approvals,
}: Params) {
  const { t, lang, toast, setView } = shell;
  const {
    activeProjectId,
    activeSessionId,
    activeBucket,
    projects,
    sessionIndices,
    ensureActiveSession,
  } = session;
  const {
    permissionOverrides,
    setPermissionOverrides,
    goalOverrides,
    setGoalOverrides,
    modelOverrides,
    setModelOverrides,
    workbenchModelRoute,
    sessionModelError,
    externalHandoffPending,
  } = preferences;
  const { mainChat, mainChatRef } = transcript;
  const activeGoal = mainChat[activeBucket]?.activeGoal ?? null;
  const {
    setBusyForKey,
    runningBucketRef,
    engineToBucketRef,
    noRepoCwdRef,
    quickChatSessionsRef,
    queuedInputs,
    setQueuedInputs,
    busy,
    busyKeys,
    steeredIdsRef,
    injectedSteerIdsRef,
    queuedSeqRef,
    busySinceRef,
    compactingBucketsRef,
    setCompactingBuckets,
  } = runtime;
  const { approvalQueue, setApprovalQueue, setApproval, approvalBucketsRef } = approvals;
  const approvalSubmissionsRef = useRef(
    new Map<string, { signature: string; promise: Promise<void> }>(),
  );
  // Request identities (`approvalKey`), like the keys of approvalBucketsRef.
  const acknowledgedApprovalKeysRef = useRef(new Set<string>());
  const retiredApprovalKeysRef = useRef(new Set<string>());
  const retiredQuestionKeysRef = useRef(new Set<string>());
  // Project the legacy focused approval from the committed queue. Queue
  // updaters stay pure even when StrictMode or a concurrent render replays them.
  useEffect(() => {
    const liveQueue = approvalQueue.filter(
      (entry) => !retiredApprovalKeysRef.current.has(approvalKey(entry)),
    );
    if (liveQueue.length !== approvalQueue.length) setApprovalQueue(liveQueue);
    setApproval((current) => {
      if (current && liveQueue.some((entry) => approvalKey(entry) === approvalKey(current))) {
        return current;
      }
      return liveQueue[0] ?? null;
    });
    for (const key of acknowledgedApprovalKeysRef.current) {
      if (!approvalQueue.some((entry) => approvalKey(entry) === key)) {
        approvalBucketsRef.current.delete(key);
        acknowledgedApprovalKeysRef.current.delete(key);
      }
    }
  }, [approvalQueue, setApproval, approvalBucketsRef]);
  const pendingLaunchesRef = useRef(
    new Map<
      string,
      { cancelled: boolean; cancel(): void; discard(): void }
    >(),
  );
  const launchVersionsRef = useRef(new Map<string, symbol>());
  const stopping = useRef(
    new Map<string, { launch?: symbol; startedAt?: number }>(),
  );
  // Retire delivery authority synchronously, before the recovery RPC can run.
  // Held payloads are separate from the steer queue so late acknowledgements
  // cannot delete them or turn them into an automatic resend.
  const recoveryBlocksRef = useRef(new Set<string>());
  const recoveryGenerationsRef = useRef(new Map<string, number>());
  const inFlightInputsRef = useRef(
    new Map<
      symbol,
      {
        bucket: string;
        item: RecoveryHeldInput;
        engineSessionId: string;
        startedAt: number | undefined;
      }
    >(),
  );
  // Changing the model selects the next turn. Host completion can retire the
  // current turn before its send promise settles, even in the same bucket.
  const clearBusy = (bucket: string) => {
    setBusyForKey(bucket, false);
    if (runningBucketRef.current === bucket) runningBucketRef.current = null;
  };
  const executingTurn = useCallback(
    (bucket: string) => {
      const version = launchVersionsRef.current.get(bucket);
      const turn = version && inFlightInputsRef.current.get(version);
      return turn?.bucket === bucket && turn.startedAt === busySinceRef.current.get(bucket)
        ? turn
        : undefined;
    },
    [busySinceRef],
  );
  const { heldRecoveryInputs, holdInputs, takeReady, confirmed } = useHeldRecoveryInputs();
  const beginOutputHistoryRecovery = (bucket = activeBucket): void => {
    stopping.current.delete(bucket);
    recoveryBlocksRef.current.add(bucket);
    recoveryGenerationsRef.current.set(
      bucket,
      (recoveryGenerationsRef.current.get(bucket) ?? 0) + 1,
    );
    const engineId = resolveEngineSessionIdForBucket(bucket);
    launchVersionsRef.current.delete(bucket);
    const pending = pendingLaunchesRef.current.get(bucket);
    if (pending) {
      pending.cancelled = true;
      pending.discard();
    }
    pendingLaunchesRef.current.delete(bucket);
    const inputs = new Map(
      (queuedInputs[bucket] ?? []).filter(item => !item.hostQueued).map((item): [string, RecoveryHeldInput] => [
        item.clientMessageId,
        item.unconfirmed ? { ...item, manualReviewOnly: "unconfirmed" } : item,
      ]),
    );
    for (const [version, input] of inFlightInputsRef.current) {
      if (input.bucket !== bucket) continue;
      // A render can still see the queue entry that has just launched.
      // Preserve its position and use the in-flight delivery state.
      inputs.set(input.item.clientMessageId, input.item);
      inFlightInputsRef.current.delete(version);
    }
    holdInputs(bucket, [...inputs.values()]);
    setQueuedInputs(previous => {
      const kept = previous[bucket]?.filter(i => i.hostQueued);
      return kept?.length ? { ...previous, [bucket]: kept } : clearQueuedInput(previous, bucket);
    });
    for (const item of inputs.values()) {
      steeredIdsRef.current.delete(item.id);
      injectedSteerIdsRef.current.delete(item.id);
      goalYieldIdsRef.current.delete(item.id);
    }
    const belongs = (entry: ApprovalRequestEnvelope) =>
      engineId && entry.sessionId
        ? entry.sessionId === engineId
        : approvalBucketsRef.current.get(approvalKey(entry)) === bucket;
    for (const entry of approvalQueue)
      if (belongs(entry)) retiredApprovalKeysRef.current.add(approvalKey(entry));
    for (const message of mainChatRef.current[bucket]?.messages ?? [])
      retiredQuestionKeysRef.current.add(`${bucket}\0${message.requestId}`);
    setApprovalQueue((previous) => previous.filter((entry) => !belongs(entry)));
    setApproval((previous) => (previous && belongs(previous) ? null : previous));
    if (pending) {
      clearBusy(bucket);
    }
  };
  const captureApprovalFence = (bucket: string, requestId: string): (() => boolean) => {
    const generation = recoveryGenerationsRef.current.get(bucket);
    return () =>
      !retiredQuestionKeysRef.current.has(`${bucket}\0${requestId}`) &&
      !recoveryBlocksRef.current.has(bucket) &&
      recoveryGenerationsRef.current.get(bucket) === generation;
  };
  const finishOutputHistoryRecovery = (bucket = activeBucket): void => {
    if (!recoveryBlocksRef.current.has(bucket)) return;
    recoveryBlocksRef.current.delete(bucket);
  };
  const confirmHeldRecoveryInputs = (): void => {
    if (recoveryBlocksRef.current.has(activeBucket)) return;
    const held = takeReady(activeBucket);
    for (const item of held) queueInput(item.text, { ...item, bucket: activeBucket, clientMessageId: newQueuedId() });
  };

  // Queued ids already offered to the running turn.
  const offering = useRef(new Map<string, Promise<unknown>>());
  const [offerRevision, refreshOffers] = useState(0);
  const queueError = () => toast({ message: t("misc.app.queueChangeFailed"), variant: "error" });
  const workQueue = useWorkQueue(activeBucket, queuedInputs, {
    set: setQueuedInputs, injected: injectedSteerIdsRef.current,
    confirmed,
    failed: queueError,
  });
  const goalYieldIdsRef = useRef(new Set<string>());
  const dispatchedGoalAnswers = useRef(new WeakSet<QueuedItem>());
  const handoffRef = useRef({ activeBucket, externalHandoffPending });
  handoffRef.current = { activeBucket, externalHandoffPending };
  // A returned payload needs a fresh model choice and keeps its place ahead
  // of later submissions until this conversation has drained.
  const modelQueueRecovery = useRef(new Map<string, string | null>());
  const [modelQueueRelease, setModelQueueRelease] = useState(0);
  const releaseModelBlockedQueue = (bucket: string, modelKey: string): void => {
    if (!modelQueueRecovery.current.has(bucket)) return;
    modelQueueRecovery.current.set(bucket, modelKey);
    setModelQueueRelease((version) => version + 1);
  };
  const modelQueueBlocked = (bucket: string) => {
    const selected = modelQueueRecovery.current.get(bucket);
    if (selected === undefined) return false;
    const route = workbenchModelRoute(bucket);
    return selected === null || !("key" in route) || route.key !== selected;
  };
  const returnToQueue = (bucket: string, entries: QueuedItem[]) => {
    modelQueueRecovery.current.set(bucket, null);
    setQueuedInputs((previous) => {
      const restored = new Set(entries.map(({ clientMessageId }) => clientMessageId));
      return {
        ...previous,
        [bucket]: [
          ...entries,
          ...(previous[bucket] ?? []).filter(
            ({ clientMessageId }) => !restored.has(clientMessageId),
          ),
        ],
      };
    });
  };
  const modelErrorFor = (bucket: string, route = workbenchModelRoute(bucket)) =>
    "reason" in route
      ? route.message ||
        t(
          route.reason === "loading"
            ? "misc.app.readingSessionModel"
            : "misc.app.reselectSessionModel",
        )
      : bucket === handoffRef.current.activeBucket && handoffRef.current.externalHandoffPending
        ? t("chat.model.loadingHandoff")
        : undefined;

  const send = (text: string, options: Parameters<typeof sendTurn>[1] = {}): Promise<void> => {
    const bucket = options.bucket ?? activeBucket;
    if (
      (modelQueueRecovery.current.has(bucket) || workQueue.get(bucket)?.hasBacklog) &&
      !options.continueGoal &&
      !options.goalReplyKey &&
      !modelErrorFor(bucket)
    ) {
      queueInput(text, { ...options, bucket });
      return Promise.resolve();
    }
    return submitInput(text, options);
  };

  const submitInput = async (
    text: string,
    options: Parameters<typeof sendTurn>[1] = {},
  ): Promise<void> => {
    const bucket = options.bucket ?? activeBucket;
    const route = workbenchModelRoute(bucket);
    const modelError = modelErrorFor(bucket, route);
    if (modelError) {
      if (options.continueGoal) throw new Error(modelError);
      toast({ message: modelError, variant: "error" });
      return;
    }
    if (compactingBucketsRef.current.has(bucket)) {
      queueInput(text, { ...options, bucket });
      return;
    }
    if (!("key" in route)) return;
    const stillConfirmed = (target = bucket) => {
      const current = workbenchModelRoute(target);
      return "key" in current && current.key === route.key && !modelErrorFor(target, current);
    };
    const key = options.goalReplyKey;
    if (key && recoveryBlocksRef.current.has(bucket))
      throw new Error("Recover the conversation before answering this Goal question.");
    return sendTurn(text, options, route.key, stillConfirmed);
  };

  const sendTurn = (
    text: string,
    sendOpts: {
      bucket?: string;
      clientMessageId?: string;
      attachments?: InputAttachmentMeta[];
      workspaceProfile?: string;
      displayText?: string;
      suppressGoal?: boolean;
      continueGoal?: boolean;
      goalReplyKey?: string;
      goalEnabled?: boolean;
      onQueuedAccepted?: () => void;
      onUnsent?: (
        bucket: string,
        clientMessageId?: string,
        hasQueuedFollowUps?: boolean,
      ) => boolean | void;
    },
    sendModelKey: string | null,
    stillConfirmed: (bucket?: string) => boolean,
  ): Promise<void> => {
    // createSession updates the local projection immediately; Main must
    // acknowledge its durable directory entry before either runtime starts.
    const parsedBucket = sendOpts.bucket ? parsePanelBucket(sendOpts.bucket) : null;
    // Captured before the draft bucket migrates: the source basis of a first run's model.
    const draftRoute = workbenchModelRoute(sendOpts.bucket ?? activeBucket);
    const modelSource = "source" in draftRoute ? draftRoute.source : undefined;
    // An explicit effort travels with its own model only; it is never dropped.
    const sendEffort =
      "key" in draftRoute && draftRoute.key === sendModelKey ? draftRoute.effort : undefined;
    const targetProjectId = parsedBucket ? parsedBucket.projectId : activeProjectId;
    const targetSessionId = parsedBucket ? parsedBucket.sessionId : activeSessionId;
    let port: ReturnType<typeof captureWorkbenchPort>;
    try {
      port = captureWorkbenchPort();
    } catch (error) {
      sendOpts.onUnsent?.(sendOpts.bucket ?? activeBucket);
      throw error;
    }
    const wasDraft = targetSessionId === null;
    const sid = targetSessionId ?? ensureActiveSession(targetProjectId);
    const bucket = bucketKey(targetProjectId, sid);
    if (recoveryBlocksRef.current.has(bucket)) {
      holdInputs(bucket, [
        {
          id: newQueuedId(),
          text,
          clientMessageId: sendOpts.clientMessageId ?? newQueuedId(),
          attachments: sendOpts.attachments,
          goalReplyKey: sendOpts.goalReplyKey,
          suppressGoal: sendOpts.suppressGoal,
          displayText: sendOpts.displayText,
        },
      ]);
      return Promise.resolve();
    }

    // A reply can join a live turn. Its receipt must not retire that turn's
    // busy state, stop target or completion watcher.
    const joining = !!(sendOpts.goalReplyKey &&
      (busySinceRef.current.has(bucket) || busyKeys.has(bucket)));
    const original = launchVersionsRef.current.get(bucket);
    const launchVersion = Symbol();
    const ownsCurrentLaunch = () => launchVersionsRef.current.get(bucket) ===
      (joining ? original : launchVersion);
    const projectBucketSegment = projectBucketSegmentFor(targetProjectId);
    const targetProject = projects.find((project) => project.id === targetProjectId) ?? null;
    // A draft's pre-send toggles (permission/goal/model) were keyed under the
    // SHARED draft bucket (<repo>::_none_), NOT the freshly-created real session
    // bucket that `ensureActiveSession` just produced above. Read them from the
    // draft bucket on first send, else the draft's Goal toggle is silently
    // dropped (composer icon stays lit — it reads activeBucket = draft — while
    // the send reads the empty real bucket → goal never set). The migration
    // below then moves the override onto the real bucket for follow-ups.
    const overrideBucket = wasDraft ? (sendOpts.bucket ?? activeBucket) : bucket;
    // Only a level the user picked. Without one the Host applies the default in force.
    const sendPermissionMode = permissionOverrides[overrideBucket] ?? null;
    // Answering an existing goal must not consume the ordinary composer's
    // "make this message a new goal" toggle or replace the current objective.
    const sendGoalEnabled =
      !sendOpts.continueGoal && (sendOpts.goalEnabled ?? goalOverrides[overrideBucket] ?? false);
    const clientMessageId = sendOpts.clientMessageId ?? newQueuedId();
    const goalBeforeSend = mainChatRef.current[bucket]?.activeGoal ?? null;
    const displayText = sendOpts.displayText ?? text;
    const inFlightItem: RecoveryHeldInput = {
      id: clientMessageId,
      clientMessageId,
      text,
      displayText,
      goalReplyKey: sendOpts.goalReplyKey,
      suppressGoal: sendOpts.suppressGoal,
      attachments: sendOpts.attachments,
    };

    // A draft has no sessionId, so its permission/goal overrides were keyed
    // under the SHARED per-repo "_none_" bucket (bucketKey collapses every
    // draft to <repo>::_none_). On the first send the draft solidifies into a
    // real session — migrate the override onto the real bucket so the choice
    // FOLLOWS this session, then clear the shared draft slot so it doesn't
    // "粘连" onto the next 新对话 / other drafts in this project (#11 per-session
    // permission stickiness).
    if (wasDraft && bucket !== (sendOpts.bucket ?? activeBucket)) {
      const draftBucket = sendOpts.bucket ?? activeBucket;
      setPermissionOverrides((prev) => migrateBucketOverride(prev, draftBucket, bucket));
      setGoalOverrides((prev) => migrateBucketOverride(prev, draftBucket, bucket));
      setModelOverrides((prev) => migrateBucketOverride(prev, draftBucket, bucket));
    }
    // Look up any previously-bound engine sessionId for this UI session.
    // Pre-multi-session sessions on disk may have an engineSessionId that
    // differs from the UI sessionId (the old auto-bound flow). For brand
    // new sessions we use the UI sessionId directly as the engine
    // sessionId so the engineToBucket route is populated synchronously.
    const summary =
      sessionIndices[projectBucketSegment]?.sessions.find((s) => s.id === sid) ??
      workbenchDirectory.project(targetProjectId).sessions.find((s) => s.id === sid);
    // Keep the first turn's target when the draft acquires a durable id.
    const firstRun = wasDraft || (summary?.pendingFirstRun === true && !summary.engineSessionId);
    if (sendModelKey && firstRun) {
      noteDesktopModelChoice(bucket, sendModelKey);
      setModelOverrides((previous) => ({ ...previous, [bucket]: sendModelKey }));
    }
    // A provider's own thread id is its resume key, never a Session id.
    const engineSessionId = sid;
    const staged = stageWorkbenchInput(port, targetProjectId, engineSessionId, clientMessageId, {
      text,
      displayText,
      attachments: sendOpts.attachments,
      continueGoal: sendOpts.continueGoal,
      suppressGoal: sendOpts.suppressGoal,
      goalReplyKey: sendOpts.goalReplyKey,
      goalEnabled: sendGoalEnabled,
    });
    if (!joining) launchVersionsRef.current.set(bucket, launchVersion);
    window.codeshell.log("send", {
      textLen: text.length,
      repo: targetProject?.name ?? null,
      bucket,
      engineSessionId,
      clientMessageId,
    });
    if (!joining) {
      setBusyForKey(bucket, true);
      runningBucketRef.current = bucket;
    }
    inFlightInputsRef.current.set(launchVersion, {
      bucket,
      item: inFlightItem,
      engineSessionId,
      startedAt: busySinceRef.current.get(bucket),
    });
    // Register the route NOW so concurrent sends can each find their own
    // bucket. session_started will reinforce this with the same value (or
    // overwrite with the engine-generated id for legacy sessions).
    engineToBucketRef.current.set(engineSessionId, bucket);

    if (firstRun)
      workbenchDirectory.edit(targetProjectId, sid, (row) => ({
        ...row,
        title: row.title === "新对话" ? titleFromWire(displayText) : row.title,
        modelSource,
      }));
    const needsBinding = firstRun;
    const opts = workbenchOptions({
      engineSessionId,
      bucket,
      clientMessageId,
      summary,
      sendEffort,
      targetProject,
      sessions: sessionIndices[projectBucketSegment]?.sessions,
      noRepoCwd: noRepoCwdRef.current,
      text,
      displayText,
      sendPermissionMode,
      sendGoalEnabled,
      sendOpts,
    });
    // Pass a new objective only for an explicit Goal send; ordinary follow-ups
    // inherit there instead of replacing the goal with a renderer snapshot.
    const hasActiveGoal =
      !sendOpts.suppressGoal && (!!opts.goal || (!!goalBeforeSend && !goalBeforeSend.paused));
    // v3 takes settings from the registered row. Only an explicit local
    // choice can edit it. Never publish cached UI defaults over Host settings.
    const permissionEdit = preferences.pendingPermissions?.current.get(bucket);
    const modelEdit = pendingDesktopModelChoice(bucket, sendModelKey);

    let routeRevoked = false;
    let inputSubmitted = false;
    const pendingLaunch = {
      cancelled: false,
      discard: staged.discard,
      cancel: () => staged.unsent(),
    };
    const verifyTarget = () => {
      if (pendingLaunch.cancelled || !ownsCurrentLaunch()) throw new Error("Launch cancelled");
      port.verify();
      staged.verify();
      const current = workbenchModelRoute(bucket);
      // The visible Session's pending external handoff outranks both pins
      // below: its transcript is not ready, so nothing is sent to it yet.
      const handoffWaiting =
        bucket === handoffRef.current.activeBucket && handoffRef.current.externalHandoffPending;
      if (
        (!handoffWaiting && holdsWorkbenchRoute(current, firstRun, bucket, sendModelKey)) ||
        stillConfirmed(bucket)
      )
        return;
      routeRevoked = true;
      throw new Error(t("misc.app.reselectSessionModel"));
    };
    let retireRegistration: (() => void) | undefined;
    let registered = false;
    const bind = () => {
      if (!needsBinding || registered) return;
      registered = true;
      const draft = workbenchDirectory
        .project(targetProjectId)
        .sessions.find((row) => row.id === sid);
      if (draft?.pendingFirstRun)
        workbenchDirectory.edit(targetProjectId, sid, ({ pendingFirstRun: _draft, ...row }) => ({
          ...row,
          engineSessionId,
        }));
      const patch = {
        ...(modelSource && { modelSource }),
        ...(summary?.teamId &&
          summary.teamRole && { team: { id: summary.teamId, role: summary.teamRole } }),
        ...((draft?.titleManual || summary?.titleManual) && {
          customTitle: draft?.titleManual ? draft.title : summary?.title,
        }),
        ...(draft?.pinned && { pinned: true }),
      };
      void workbenchDirectory.bindRegistered(port, engineSessionId, patch).catch((error) =>
        toast({
          message: t("misc.session.saveFailed"),
          detail: String(error),
          variant: "error",
        }),
      );
    };
    const publishInput = () => {
      if (!joining) pendingLaunchesRef.current.delete(bucket);
      // Until the first submission, a materialized draft has no Host
      // transcript. Binding earlier starts a handoff read for a nonexistent
      // Session, which can block the very submission that creates it.
      if (firstRun)
        retireRegistration = port.onRegistered(engineSessionId, bind);
      else bind();
      if (opts.goal) setGoalOverrides((prev) => ({ ...prev, [bucket]: false }));
      inFlightItem.manualReviewOnly = "unconfirmed";
      staged.posted(true);
      markSent(bucket, engineSessionId, opts);
      playThemeSound("send");
      inputSubmitted = true;
    };
    if (!joining) pendingLaunchesRef.current.set(bucket, pendingLaunch);
    const startRun = Promise.resolve().then(async () => {
      if (pendingLaunch.cancelled || !ownsCurrentLaunch()) return null;

      verifyTarget();
      const caps = await port.client.runtimeCapabilities({
        target: firstRun ? targetProjectId ? { projectId: targetProjectId } : { noRepo: true }
          : { sessionId: engineSessionId },
        model: sendModelKey,
      });
      verifyTarget();
      if (!caps) throw Error(t("misc.app.reselectSessionModel"));
      if (caps.effort === false && sendEffort)
        throw new Error(t("misc.app.effortUnsupported", { effort: sendEffort }));
      if (!firstRun && !joining && (modelEdit || permissionEdit)) {
        await port.configure(engineSessionId, targetProjectId, {
          ...(modelEdit && { model: modelEdit, effort: sendEffort ?? null }),
          ...(permissionEdit && { permission: opts.permissionMode ?? null }),
        }, "confirm");
        verifyTarget();
        if (
          permissionEdit &&
          preferences.pendingPermissions?.current.get(bucket) === permissionEdit
        )
          preferences.pendingPermissions.current.delete(bucket);
      }
      const version = workbenchGoalVersion(goalBeforeSend, !!opts.goal,
        !!sendOpts.continueGoal && !sendOpts.suppressGoal, sendOpts.goalReplyKey);
      const context = caps.handoff && !firstRun
        ? await readHandoff(port, targetProjectId, engineSessionId, clientMessageId)
        : undefined;
      return runAfterModelSwitch({
        sessionId: engineSessionId,
        model: sendModelKey,
        text,
        opts: { ...opts, hasGoal: hasActiveGoal, initialContext: context },
        run: (input, options) => {
          verifyTarget();
          publishInput();
          return window.codeshell.run(input, { ...options, ...version });
        },
      });
    });
    return startRun
      .then(async (r) => {
        const rejected = r?.reason === "input_rejected";
        if (rejected) {
          // The Host keeps this refusal under the input's identity. Trying
          // again is a new input, even if Stop already retired this launch.
          if (recoveryBlocksRef.current.has(bucket)) staged.discard();
          else staged.rejected(newQueuedId());
        }
        if (pendingLaunch.cancelled || !ownsCurrentLaunch()) return;
        if (!inputSubmitted) throw new Error("Launch not submitted");
        if (routeRevoked) throw new Error(t("misc.app.reselectSessionModel"));
        const turnId = acceptedTurnId(r);
        if (turnId) sendOpts.onQueuedAccepted?.();
        const launched = inFlightInputsRef.current.get(launchVersion);
        // The turn may have ended before its acceptance was read.
        const running =
          turnId !== undefined &&
          busySinceRef.current.has(bucket) &&
          busySinceRef.current.get(bucket) === launched?.startedAt;
        const ended = !joining && running && untilTurnEnds(bucket, turnId);
        if (!rejected) settleInput(staged, r, clientMessageId, newQueuedId);
        if (joining) {
          reportRunResult(r, true, t, toast);
          return;
        }
        if (pendingLaunchesRef.current.get(bucket) === pendingLaunch) {
          pendingLaunchesRef.current.delete(bucket);
        }
        if (ended) {
          refreshOffers(v => v + 1);
          window.codeshell.log("run.accepted", { bucket, turnId });
          reportRunResult(r, sendOpts.continueGoal, t, toast);
          await followAcceptedTurn(
            { port, projectId: targetProjectId, sessionId: engineSessionId, bucket, turnId, ended },
            () => setBusyForKey(bucket, false),
          );
          if (ownsCurrentLaunch() && runningBucketRef.current === bucket)
            runningBucketRef.current = null;
          return;
        }
        // Belt-and-braces: clear busy for THIS run's bucket even if the
        // stream never delivered turn_complete (e.g. error in setup, or
        // the worker shutdown before flushing the event). Use the closed-
        // over `bucket`, not runningBucketRef — concurrent sends may have
        // moved the ref by the time we resolve.
        clearBusy(bucket);
        window.codeshell.log("run.resolved", {
          bucket,
          result: r as unknown as Record<string, unknown>,
        });
        // The inline recovery actions already explain this refused input.
        if (!rejected || sendOpts.continueGoal || !port.client.occupiedSession(engineSessionId))
          reportRunResult(r, sendOpts.continueGoal, t, toast);
      })
      .catch(async (err) => {
        if (pendingLaunch.cancelled || !ownsCurrentLaunch()) return;
        if (pendingLaunchesRef.current.get(bucket) === pendingLaunch) {
          pendingLaunchesRef.current.delete(bucket);
        }
        const unsent = !inputSubmitted || readRunDelivery(err, clientMessageId) === "not_sent";
        if (unsent) staged.unsent();
        else staged.unknown(newQueuedId());
        if (!joining) clearBusy(bucket);
        window.codeshell.log("run.rejected", {
          bucket,
          error: String((err as Error)?.message ?? err),
        });
        if (unsent && sendOpts.continueGoal) throw err;
      })
      .finally(() => {
        retireRegistration?.();
        inFlightInputsRef.current.delete(launchVersion);
      });
  };

  const resending = useRef(new Set<string>());
  const retryInput = (clientMessageId: string) => {
    if (resending.current.has(clientMessageId)) return;
    if (
      !activeSessionId ||
      busySinceRef.current.has(activeBucket) ||
      pendingLaunchesRef.current.has(activeBucket) ||
      compactingBucketsRef.current.has(activeBucket) ||
      recoveryBlocksRef.current.has(activeBucket) ||
      modelErrorFor(activeBucket)
    )
      return;
    const sessionId = resolveEngineSessionIdForBucket(activeBucket);
    if (!sessionId) return;
    const payload = readRetry(activeProjectId, sessionId, clientMessageId, activeGoal);
    if (!payload) return;
    const { text, ...options } = payload;
    resending.current.add(clientMessageId);
    void submitInput(text, { ...options, clientMessageId, bucket: activeBucket })
      .catch(() => {})
      .finally(() => resending.current.delete(clientMessageId));
  };

  const sendQuickChat = (
    session: QuickChatSessionRef,
    text: string,
    sendOpts: { attachments?: InputAttachmentMeta[]; displayText?: string } = {},
  ): void => {
    const prompt = text.trim();
    const attachments = sendOpts.attachments ?? [];
    const { binding, bucket, sessionId, key } = session;
    const current = () => quickChatSessionsRef.current[key]?.binding === binding;
    if ((!prompt && !attachments.length) || !binding || !current()) return;
    const inputId = newQueuedId();
    playThemeSound("send");
    void binding.handle
      .submit({
        operationId: inputId,
        inputId,
        text: prompt,
        displayText: sendOpts.displayText ?? prompt,
        ...(attachments.length > 0 && { attachments: JSON.parse(JSON.stringify(attachments)) }),
      })
      .then(async ({ receipt }) => {
        if (!current()) return;
        if (receipt.status !== "accepted") {
          toast({
            variant: "error",
            message:
              receipt.status === "rejected"
                ? receipt.message || t("misc.app.requestRejected")
                : t("misc.runDelivery.unknown"),
          });
          return;
        }
        const cwd = session.cwd ?? noRepoCwdRef.current;
        if (cwd && attachments.length) {
          await window.codeshell.markAttachmentsSent({ cwd, sessionId, attachments }).catch((err) =>
            window.codeshell.log("quick_chat.attachments.mark_sent_failed", {
              bucket,
              error: String(err),
            }),
          );
        }
      })
      .catch((error: unknown) => {
        if (!current()) return;
        const unsent =
          error &&
          typeof error === "object" &&
          "delivery" in error &&
          error.delivery === "not_sent";
        toast({
          variant: "error",
          message: isSessionOperationUnsupported(error) && unsent
            ? t("panels.quickChat.unsupported")
            : t(unsent ? "misc.runDelivery.notSent" : "misc.runDelivery.unknown"),
        });
      });
  };

  // setCompactingForKey replaces this set and schedules a render on both RPC outcomes.
  const compactingBuckets = compactingBucketsRef.current;

  // The turn an unconfirmed steer was sent into has ended. Taking the entry back
  // proves it was never delivered; anything else leaves the decision to the user.
  const settlingSteersRef = useRef(new Set<string>());
  const settleUnconfirmedSteers = (bucket: string): boolean => {
    const waiting = (queuedInputs[bucket] ?? []).filter(
      (item) => !item.hostQueued && steeredIdsRef.current.has(item.id),
    );
    const engineSessionId = resolveEngineSessionIdForBucket(bucket);
    for (const { id } of waiting) {
      if (settlingSteersRef.current.has(id)) continue;
      settlingSteersRef.current.add(id);
      const settle = (removed: boolean) => {
        settlingSteersRef.current.delete(id);
        // Dismissed, confirmed or resent by the user meanwhile.
        if (!steeredIdsRef.current.delete(id)) return;
        setQueuedInputs((prev) => setQueuedInputUnconfirmed(prev, bucket, id, !removed));
        if (removed) refreshOffers(v => v + 1);
      };
      void Promise.resolve(engineSessionId && withdrawWork(engineSessionId, id)).then(
        (reply) => settle(!!reply && reply.removed === true),
        () => settle(false),
      );
    }
    return waiting.length > 0;
  };

  const resendUnconfirmedInput = (id: string): void => {
    // Same message identity: the Host and Core ignore it if it did arrive.
    steeredIdsRef.current.delete(id);
    if (queuedInputs[activeBucket]?.find(i => i.id === id)?.hostQueued) {
      workQueue.get(activeBucket)?.resend(id);
      return;
    }
    setQueuedInputs((prev) => setQueuedInputUnconfirmed(prev, activeBucket, id, false));
  };

  // The workbench stays mounted across Host restarts. Keep unposted
  // inputs in place until this port has published its authorized directory.
  const listedPort = useSyncExternalStore(
    workbenchDirectory.subscribe,
    workbenchDirectory.connection,
  );
  const queueReady = (bucket: string) => {
    const client = workbenchClient();
    if (!listedPort || listedPort !== workbenchDirectory.connection() || listedPort !== client?.hello)
      return false;
    const { projectId, sessionId } = parsePanelBucket(bucket);
    if (!sessionId || client.isRevoked(sessionId)) return false;
    return workbenchDirectory
      .project(projectId)
      .sessions.some((row) => row.id === sessionId && !row.archived);
  };

  const sendNextQueued = (bucket: string): void => {
    if (
      pendingLaunchesRef.current.has(bucket) ||
      modelQueueBlocked(bucket) ||
      modelErrorFor(bucket) ||
      compactingBucketsRef.current.has(bucket) ||
      recoveryBlocksRef.current.has(bucket)
    )
      return;
    if (queuedInputs[bucket]?.some(item => offering.current.has(item.id) || item.awaitingRegistration)) return;
    if (settleUnconfirmedSteers(bucket)) return;
    // A rejected message stays visible until an explicit retry with a new key.
    const entries = (queuedInputs[bucket] ?? []).filter((entry) => !entry.unconfirmed && !entry.rejected);
    const item = entries[0];
    // A yield belongs to the turn that is ending. Remaining messages also need
    // to be able to yield the next turn (including one started by a Goal reply).
    for (const entry of entries) goalYieldIdsRef.current.delete(entry.id);
    // The Host sends what it holds, and decides whether an answer still fits its question.
    if (item?.hostQueued) return;
    if (item?.goalReplyKey) {
      if (dispatchedGoalAnswers.current.has(item)) return;
      dispatchedGoalAnswers.current.add(item);
      setQueuedInputs((previous) => removeQueuedInputById(previous, bucket, item.id));
      const goal = mainChatRef.current[bucket]?.activeGoal ?? null;
      if (goalReplyKey(goal, goalQuestionOf(goal)?.text) === item.goalReplyKey) {
        // Consent is never merged with other queued text.
        void submitInput(item.text, {
          bucket,
          goalReplyKey: item.goalReplyKey,
          clientMessageId: item.clientMessageId,
          attachments: item.attachments,
          displayText: item.displayText,
          continueGoal: true,
          onUnsent: () => {
            dispatchedGoalAnswers.current.delete(item);
            returnToQueue(bucket, [item]);
          },
        }).catch(() => {
          // send restores the question and reports a launch failure.
        });
      }
      return;
    }
    if (!item || injectedSteerIdsRef.current.has(item.id)) return;
    // The turn ended. A steer it never read ended with it, so this send() is
    // the only delivery.
    steeredIdsRef.current.delete(item.id);
    injectedSteerIdsRef.current.delete(item.id);
    setQueuedInputs((prev) => removeQueuedInputById(prev, bucket, item.id));
    if (item.text || (item.attachments?.length ?? 0) > 0) {
      void submitInput(item.text, {
        bucket,
        clientMessageId: item.clientMessageId,
        attachments: item.attachments,
        displayText: item.displayText,
        suppressGoal: item.suppressGoal,
        onUnsent: () => returnToQueue(bucket, [item]),
      });
    }
  };

  useEffect(() => {
    if (
      !activeSessionId ||
      modelQueueBlocked(activeBucket) ||
      modelErrorFor(activeBucket) ||
      compactingBucketsRef.current.has(activeBucket) ||
      recoveryBlocksRef.current.has(activeBucket)
    )
      return;
    const queued = queuedInputs[activeBucket];
    if (!queued?.length || !queueReady(activeBucket)) return;

    // What is offered to a running turn is handled for all buckets below.
    if (busy) return;

    // !busy: no live run in the viewed conversation; send its next queued turn.
    sendNextQueued(activeBucket);
  }, [
    listedPort,
    offerRevision,
    busy,
    activeBucket,
    activeSessionId,
    queuedInputs,
    activeGoal,
    compactingBuckets,
    sessionModelError,
    externalHandoffPending,
    modelQueueRelease,
  ]);

  // A queued follow-up belongs to its conversation, not to the view. When a
  // background conversation's run ends (external runtimes cannot steer, so
  // they always wait for this), send its next serialized turn there.
  useEffect(() => {
    for (const bucket of Object.keys(queuedInputs)) {
      if (
        bucket === activeBucket ||
        modelQueueBlocked(bucket) ||
        modelErrorFor(bucket) ||
        busyKeys.has(bucket) ||
        compactingBucketsRef.current.has(bucket) ||
        recoveryBlocksRef.current.has(bucket)
      )
        continue;
      if (!queuedInputs[bucket]?.length || quickChatSessionIdFromBucket(bucket)) continue;
      if (!parsePanelBucket(bucket).sessionId || !queueReady(bucket)) continue;
      const head = queuedInputs[bucket]?.[0];
      if (head?.hostQueued && (head.paused || head.otherSender || head.unconfirmed || head.rejected)) continue;
      sendNextQueued(bucket);
      return; // one bucket per pass: its queue update re-runs this effect
    }
  }, [
    listedPort,
    offerRevision,
    activeBucket,
    busyKeys,
    queuedInputs,
    compactingBuckets,
    modelOverrides,
    workbenchModelRoute,
    modelQueueRelease,
  ]);

  useEffect(() => {
    for (const bucket of modelQueueRecovery.current.keys()) {
      if (
        !queuedInputs[bucket]?.length &&
        !busyKeys.has(bucket) &&
        !pendingLaunchesRef.current.has(bucket)
      )
        modelQueueRecovery.current.delete(bucket);
    }
  }, [busyKeys, queuedInputs]);

  const newQueuedId = (): string =>
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `q-${queuedSeqRef.current++}`;

  const queueInput = (
    text: string,
    queueOpts: {
      guideRunId?: string;
      bucket?: string;
      clientMessageId?: string;
      attachments?: InputAttachmentMeta[];
      displayText?: string;
      goalReplyKey?: string;
      suppressGoal?: boolean;
    } = {},
  ): void => {
    const id = newQueuedId();
    const clientMessageId = queueOpts.clientMessageId ?? newQueuedId();
    const trimmed = text.trim();
    const displayText = queueOpts.displayText?.trim();
    const attachments = queueOpts.attachments?.filter(Boolean) ?? [];
    if (!trimmed && !displayText && attachments.length === 0) return;
    const bucket = queueOpts.bucket ?? activeBucket;
    if (recoveryBlocksRef.current.has(bucket)) {
      holdInputs(bucket, [
        {
          id,
          text: trimmed,
          clientMessageId,
          attachments,
          displayText,
          goalReplyKey: queueOpts.goalReplyKey,
          suppressGoal: queueOpts.suppressGoal,
        },
      ]);
      return;
    }
    if (attachments.length > 0) {
      toast({ message: t("chat.queue.attachmentsDeferred") });
    }
    const preservingOrder = modelQueueRecovery.current.has(bucket);
    const awaitingRegistration = !!workbenchClient() && !isQuickChatBucket(bucket) && !!parsePanelBucket(bucket).sessionId;
    const view = workQueue.open(bucket);
    if (view) {
      const entry = {
        id,
        clientMessageId,
        text: trimmed,
        displayText,
        attachments,
        goalReplyKey: queueOpts.goalReplyKey,
        suppressGoal: queueOpts.suppressGoal,
      };
      void view.enqueue(entry, queueOpts.guideRunId).catch(() => {
        if (view.queue.state?.items.some((item) => item.mine && item.inputId === clientMessageId))
          return;
        toast({ message: t("misc.app.queueChecking") });
        holdInputs(bucket, [{ ...entry, manualReviewOnly: "unconfirmed" }]);
      });
      return;
    }
    setQueuedInputs((prev) => {
      if (preservingOrder && prev[bucket]?.some((item) => item.clientMessageId === clientMessageId))
        return prev;
      const next = enqueueQueuedInput(prev, bucket, id, trimmed, clientMessageId, {
        goalReplyKey: queueOpts.goalReplyKey,
        suppressGoal: queueOpts.suppressGoal,
        attachments,
        displayText,
      });
      if (next !== prev && awaitingRegistration) {
        const item = next[bucket]?.find(i => i.id === id);
        if (item) item.awaitingRegistration = true;
      }
      return next;
    });
  };

  const forceSend = (
    text: string,
    forceOpts: {
      bucket?: string;
      clientMessageId?: string;
      attachments?: InputAttachmentMeta[];
      displayText?: string;
    } = {},
  ): void => {
    const bucket = forceOpts.bucket ?? activeBucket;
    if (
      modelQueueRecovery.current.has(bucket) ||
      modelErrorFor(bucket) ||
      compactingBucketsRef.current.has(bucket) ||
      recoveryBlocksRef.current.has(bucket)
    ) {
      queueInput(text, forceOpts);
      return;
    }
    const guideRunId = guideTarget(resolveEngineSessionIdForBucket(bucket), bucket);
    if (!guideRunId || !workQueue.open(bucket)) {
      toast({ message: t("misc.app.stopUnconfirmed"), variant: "error" });
      queueInput(text, forceOpts);
      return;
    }
    queueInput(text, { ...forceOpts, guideRunId });
  };

  const clearActiveQueuedInput = (): void => {
    const ids = (queuedInputs[activeBucket] ?? [])
      .filter((item) => (!item.goalReplyKey || item.rejected) && !(item.hostQueued && item.unconfirmed))
      .map((item) => item.id);
    ids.forEach(removeActiveQueuedInput);
  };

  const removeActiveQueuedInput = (id: string): void => {
    const item = queuedInputs[activeBucket]?.find((entry) => entry.id === id);
    if (!item) return;
    const bucket = activeBucket;
    // Drop BY ID, not index — the queue may shift between click and the async
    // unsteer reply (another item could inject/remove meanwhile).
    const drop = (): void => {
      steeredIdsRef.current.delete(item.id);
      injectedSteerIdsRef.current.delete(item.id);
      if (item.hostQueued) workQueue.get(bucket)?.cancel(id);
      else setQueuedInputs((prev) => removeQueuedInputById(prev, bucket, item.id));
    };
    const engineSessionId = resolveEngineSessionIdForBucket(bucket);
    const pending = offering.current.get(id);
    if (pending) {
      void pending.then(() => removeActiveQueuedInput(id));
      return;
    }
    if (!engineSessionId || !steeredIdsRef.current.has(item.id)) {
      // Never steered (idle queue) — safe to drop immediately.
      drop();
      return;
    }
    // Already steered: ask the engine to revoke. If it was already consumed
    // (removed === false) leave the panel entry — its steer_injected event will
    // turn it into a bubble shortly (静默, no error). rpc() resolves the whole
    // {id, result} envelope, so the flag is at .result.removed.
    void withdrawWork(engineSessionId, item.id).then((res) => {
      const removed = (res as { result?: { removed?: boolean } })?.result?.removed;
      // An unconfirmed entry may never have arrived, so no later event would remove it.
      if (removed === true || item.unconfirmed) drop();
    }).catch(() => setQueuedInputs(prev => setQueuedInputUnconfirmed(prev, bucket, id, true)));
  };

  // The Host combines confirmed unread entries.
  const guideActiveQueuedInput = (): void => {
    if (
      compactingBucketsRef.current.has(activeBucket) ||
      recoveryBlocksRef.current.has(activeBucket)
    )
      return;
    const queued = queuedInputs[activeBucket];
    if (!queued || queued.length === 0) return;
    if (queued[0]?.paused) return workQueue.get(activeBucket)?.resume();
    if (modelQueueRecovery.current.has(activeBucket)) {
      if (modelQueueBlocked(activeBucket))
        toast({ message: t("misc.app.reselectSessionModel"), variant: "error" });
      return;
    }
    const guideRunId = guideTarget(resolveEngineSessionIdForBucket(activeBucket), activeBucket);
    const view = workQueue.get(activeBucket);
    if (guideRunId && view) view.guide(guideRunId);
    else toast({ message: t("misc.app.stopUnconfirmed"), variant: "error" });
  };

  const stop = (bucketOverride?: string): void => {
    // Guard: when wired as a click handler (onClick={stop}) React passes the
    // MouseEvent as the first arg. Only honor a real string override; anything
    // else falls through to the running/active bucket. Without this the event
    // object reaches `bucket.indexOf` and throws — silently breaking Stop.
    const override = typeof bucketOverride === "string" ? bucketOverride : undefined;
    // Pending work stays paused on the Host.
    const bucket = resolveStopBucket(override, activeBucket, runningBucketRef.current);
    if (!bucket) return;
    const startedAt = busySinceRef.current.get(bucket);
    const launch = launchVersionsRef.current.get(bucket);
    const previous = stopping.current.get(bucket);
    const repeated = previous && previous.launch === launch && previous.startedAt === startedAt;
    const pendingLaunch = pendingLaunchesRef.current.get(bucket);
    const view = workQueue.get(bucket);
    // The Host holds what waits when a Stop reaches it. Only this window knows
    // of a Stop it does not send, or of a message it is still sending.
    if (repeated || pendingLaunch || view?.enqueuing) view?.pause();
    if (repeated) return;
    if (pendingLaunch) {
      // Neither runtime has received this input. Its final pre-send check
      // observes cancelled, so no Session-wide cancellation is needed.
      pendingLaunch.cancelled = true;
      pendingLaunch.cancel();
      pendingLaunchesRef.current.delete(bucket);
      launchVersionsRef.current.delete(bucket);
      clearBusy(bucket);
      return;
    }
    const engineSessionId = resolveEngineSessionIdForBucket(bucket);
    window.codeshell.log("stop.click", { bucket, engineSessionId });
    const attempt = { launch, startedAt };
    stopping.current.set(bucket, attempt);
    if (isQuickChatBucket(bucket)) {
      const binding = Object.values(quickChatSessionsRef.current).find(
        (s) => s.bucket === bucket,
      )?.binding;
      const target = binding && quickChatRunId(binding.view);
      const cancel = async () => {
        if (binding && target && (await binding.handle.stop(target)).stopped) return;
        throw Error("Unconfirmed Quick Chat stop");
      };
      // Never fall back to a session-wide cancel. The watched turn's terminal
      // state, including a concurrent newer turn, comes from the Host.
      void cancel()
        .catch(() => {
          if (
            binding &&
            Object.values(quickChatSessionsRef.current).some((s) => s.binding === binding) &&
            quickChatRunId(binding.view) === target
          )
            toast({ message: t("misc.app.stopUnconfirmed"), variant: "error" });
        })
        .finally(() => {
          if (stopping.current.get(bucket) === attempt) stopping.current.delete(bucket);
        });
      return;
    }
    const latestTurn = () => {
      if (!engineSessionId) return undefined;
      const client = workbenchClient();
      return client?.selectedSessionId === engineSessionId
        ? client.current?.state.turns.at(-1)
        : undefined;
    };
    const turn = latestTurn();
    const target = guideTarget(engineSessionId, bucket);
    const stillCurrent = () => {
      if (
        stopping.current.get(bucket) !== attempt ||
        launchVersionsRef.current.get(bucket) !== launch ||
        busySinceRef.current.get(bucket) !== startedAt
      )
        return false;
      // A later turn of this Session is not the one Stop was pressed for.
      const latest = latestTurn();
      return !turn || turn.status !== "inProgress" || latest?.turnId === turn.turnId;
    };
    const cancel = async () => {
      try {
        if (!engineSessionId) throw new Error("Missing Session for Stop");
        if (!target) {
          const client = workbenchClient();
          if (client?.selectedSessionId === engineSessionId)
            void client.current?.refresh().catch(() => {});
          throw Error("Missing turn for Stop");
        }
        // Session events or the directory end the busy state: an
        // acknowledgement precedes the turn's physical end.
        const result = (await stopWork(engineSessionId, target)) as
          | { ok?: boolean; stopped?: boolean; stopSaved?: boolean; message?: string }
          | undefined;
        if (result?.ok !== true || result.stopped !== true) throw new Error("Stop was not confirmed");
        if (result.stopSaved === false)
          toast({ message: result.message || t("misc.session.saveFailed"), variant: "error" });
      } catch {
        if (!stillCurrent()) return;
        toast({ message: t("misc.app.stopUnconfirmed"), variant: "error" });
      }
    };
    void cancel().finally(() => {
      if (stopping.current.get(bucket) === attempt) stopping.current.delete(bucket);
    });
  };

  const resolveEngineSessionIdForBucket = useCallback(
    (bucket: string): string | undefined => {
      const quickChatSessionId = quickChatSessionIdFromBucket(bucket);
      if (quickChatSessionId) return quickChatSessionId;
      const turn = executingTurn(bucket);
      if (turn) {
        return engineToBucketRef.current.get(turn.engineSessionId) === bucket
          ? turn.engineSessionId
          : undefined;
      }
      return parsePanelBucket(bucket).sessionId ?? undefined;
    },
    [executingTurn, engineToBucketRef],
  );

  // Offer each draft once to the current turn, including background Sessions.
  // Keep it visible until the Host decides or the injection event arrives.
  useEffect(() => {
    for (const bucket of busyKeys) {
      if (
        recoveryBlocksRef.current.has(bucket) ||
        !queuedInputs[bucket]?.length ||
        !queueReady(bucket)
      )
        continue;
      const route = workbenchModelRoute(bucket);
      if (
        modelErrorFor(bucket, route) ||
        "reason" in route
      )
        continue;
      const engineSessionId = resolveEngineSessionIdForBucket(bucket);
      if (!engineSessionId) continue;
      {
        if (compactingBucketsRef.current.has(bucket) || modelQueueRecovery.current.has(bucket)) continue;
        const client = workbenchClient();
        const latest = client?.selectedSessionId === engineSessionId ? client.current?.state.turns.at(-1) : null;
        const turn = acceptedTurn(bucket) ?? (latest?.status === "inProgress" ? latest.turnId : undefined);
        if (!turn) continue;
        let queueOnly = false;
        for (const item of queuedInputs[bucket]!) {
          // The Host hands its own messages to the running turn.
          if (item.hostQueued || item.awaitingRegistration) break;
          if (!canSteerQueuedItem(item)) queueOnly = true;
          const { id } = item;
          if (item.rejected || item.unconfirmed || goalYieldIdsRef.current.has(id) || injectedSteerIdsRef.current.has(id) ||
              steeredIdsRef.current.has(id) || offering.current.has(id)) continue;
          const request = offerWork(engineSessionId, turn, item, queueOnly);
          goalYieldIdsRef.current.add(id);
          const offer = request.then(kind => {
            if (injectedSteerIdsRef.current.has(id)) return;
            if (kind === "pending") steeredIdsRef.current.add(id);
            else if (kind === "inserted") {
              injectedSteerIdsRef.current.add(id);
              setQueuedInputs(prev => removeQueuedInputById(prev, bucket, id));
            } else if (kind !== "queued" && kind !== "stale") {
              // `stale`: the turn ended first, so this becomes the next one.
              setQueuedInputs(prev => setQueuedInputUnconfirmed(prev, bucket, id, true));
            }
          }).finally(() => {
            offering.current.delete(id);
            refreshOffers(v => v + 1);
          });
          offering.current.set(id, offer);
        }
      }
    }
  }, [
    listedPort,
    offerRevision,
    busyKeys,
    queuedInputs,
    modelOverrides,
    sessionModelError,
    executingTurn,
    resolveEngineSessionIdForBucket,
  ]);

  // Resolve the engine sessionId for the currently-running bucket (same logic
  // stop() uses). Returns undefined when nothing maps.
  const resolveActiveEngineSessionId = (): string | undefined =>
    resolveEngineSessionIdForBucket(runningBucketRef.current ?? activeBucket);

  const setCompactingForKey = (key: string, val: boolean): void => {
    const had = compactingBucketsRef.current.has(key);
    if (had === val) return;
    const next = new Set(compactingBucketsRef.current);
    if (val) next.add(key);
    else next.delete(key);
    compactingBucketsRef.current = next;
    setCompactingBuckets(next);
  };

  const compactActiveSession = (): void => {
    if (recoveryBlocksRef.current.has(activeBucket)) return;
    if (busyKeys.has(activeBucket)) {
      toast({ message: t("chat.compact.running"), variant: "error" });
      return;
    }
    if (compactingBucketsRef.current.has(activeBucket)) {
      toast({ message: t("chat.compact.inProgress") });
      return;
    }
    const bucket = activeBucket;
    // A Codex / Claude Code thread is not the native transcript; compacting the
    // Engine would report success while the provider keeps its whole context.
    const route = workbenchModelRoute(bucket);
    if (modelErrorFor(bucket, route)) return;
    if (!preferences.compactAvailable) {
      toast({ message: t("chat.compact.externalUnsupported"), variant: "error" });
      return;
    }
    const engineSessionId = resolveEngineSessionIdForBucket(bucket);
    if (!engineSessionId) {
      toast({ message: t("chat.compact.noSession"), variant: "error" });
      return;
    }
    setCompactingForKey(bucket, true);
    void window.codeshell
      .compactSession(engineSessionId)
      .then(({ data }) =>
        // Nothing in the conversation marks a compaction started by hand.
        toast({ message: compactOutcomeMessage(data, t, lang), variant: "success" }),
      )
      .catch((e) => {
        toast({
          message: t("chat.compact.failed", {
            error: e instanceof Error ? e.message : String(e),
          }),
          variant: "error",
        });
      })
      .finally(() => setCompactingForKey(bucket, false));
  };

  // Extend the running goal (TODO 3.1). Fired by the "approaching limit" extend
  // button; opts target whichever ceiling is closest (turns or stop-blocks).
  const extendGoal = useCallback(
    (opts: GoalExtendOpts) => extendGoalRun(resolveEngineSessionIdForBucket(activeBucket), opts),
    [activeBucket, resolveEngineSessionIdForBucket],
  );

  const decideEnvelope = (
    env: ApprovalRequestEnvelope,
    decision: "approve" | "deny",
    reason?: string,
    scope?: ApproveChoice,
    pathScope?: ApprovePathScope,
  ): Promise<void> => {
    const bucket =
      (env.sessionId ? engineToBucketRef.current.get(env.sessionId) : undefined) ??
      approvalBucketsRef.current.get(approvalKey(env));
    const generation = bucket ? recoveryGenerationsRef.current.get(bucket) : undefined;
    const key = approvalKey(env);
    const isCurrent = () =>
      !retiredApprovalKeysRef.current.has(key) &&
      (!bucket ||
        (!recoveryBlocksRef.current.has(bucket) &&
          recoveryGenerationsRef.current.get(bucket) === generation));
    if (!isCurrent()) return Promise.resolve();
    const signature = JSON.stringify([decision, reason, scope, pathScope]);
    const existing = approvalSubmissionsRef.current.get(key);
    if (existing) {
      if (existing.signature === signature) return existing.promise;
      const rejected = Promise.reject<void>(new Error(t("activityApprovals.submitting")));
      void rejected.catch(() => {});
      return rejected;
    }
    // Keep the request pending until Main/worker accepts the decision. Both
    // chat cards and the activity page can submit the same request, so share
    // one delivery promise and deliver the decision exactly once.
    const submission = Promise.resolve().then(async () => {
      if (!isCurrent()) return;
      // A person's own choice: marked so the approval log keeps it.
      const response = await window.codeshell.approve({
        ...(env.sessionId ? { sessionId: env.sessionId } : {}),
        requestId: env.requestId,
        decision,
        ...(reason !== undefined ? { reason } : {}),
        ...(decision === "approve" && scope ? { scope } : {}),
        ...(decision === "approve" && pathScope ? { pathScope } : {}),
        manual: true,
      });
      if (!isCurrent()) return;
      // The core RPC bridge returns error envelopes without rejecting.
      if (response?.error) throw decisionError(response.error, t("activityApprovals.handled"));
      // The Host logs the accepted decision; the approvals page reads it from there.
      timePhase("approval.decide", () => {
        acknowledgedApprovalKeysRef.current.add(key);
        setApprovalQueue((current) => current.filter((entry) => approvalKey(entry) !== key));
      });
      mirrorApproval(env, decision === "approve");
    });
    approvalSubmissionsRef.current.set(key, { signature, promise: submission });
    // Handle failures even for older fire-and-forget callers. The returned
    // promise still rejects so ApprovalCard can restore its controls for retry.
    void submission.then(
      () => approvalSubmissionsRef.current.delete(key),
      (error) => {
        approvalSubmissionsRef.current.delete(key);
        if (!isCurrent()) return;
        toast({
          ...(error instanceof DecisionHandledError
            ? { message: error.message }
            : {
                message: t("activityApprovals.failed"),
                detail: error instanceof Error ? error.message : String(error),
                variant: "error" as const,
              }),
        });
      },
    );
    return submission;
  };

  const approvalsForBucket = (bucket: string): ApprovalRequestEnvelope[] =>
    approvalQueue.filter(
      (env) =>
        !retiredApprovalKeysRef.current.has(approvalKey(env)) &&
        approvalBucketsRef.current.get(approvalKey(env)) === bucket,
    );
  // Settings reads can finish out of order across Sessions. A different
  // Session's earlier queue entry must not hide this conversation's approval.
  const visibleApproval = approvalsForBucket(activeBucket)[0] ?? null;

  const setViewMode = (v: ViewMode): void => setView((prev) => ({ ...prev, viewMode: v }));

  return {
    beginOutputHistoryRecovery,
    captureApprovalFence,
    deliveryEpoch: recoveryGenerationsRef.current.get(activeBucket) ?? 0,
    finishOutputHistoryRecovery,
    confirmHeldRecoveryInputs,
    heldRecoveryInputs: heldRecoveryInputs[activeBucket] ?? [],
    send,
    retryInput,
    sendQuickChat,
    queueInput,
    releaseModelBlockedQueue,
    forceSend,
    clearActiveQueuedInput,
    removeActiveQueuedInput,
    copyQueueText: async (id: string) => {
      const view = workQueue.get(activeBucket);
      if (!view) return;
      try {
        return await view.queue.copyText(id);
      } catch {
        void view.queue.refresh();
      }
    },
    moveQueuedInputUp: (id: string) => workQueue.get(activeBucket)?.moveUp(id),
    resendUnconfirmedInput,
    guideActiveQueuedInput,
    recoveringQueuedInput: modelQueueRecovery.current.has(activeBucket),
    stop,
    resolveEngineSessionIdForBucket,
    resolveActiveEngineSessionId,
    compactActiveSession,
    extendGoal,
    decideEnvelope,
    visibleApproval,
    approvalsForBucket,
    setViewMode,
  };
}
