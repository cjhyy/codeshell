import { acceptedTurn, checkTurnAfterReconnect, untilTurnEnds } from "./acceptedTurns";
import { workbenchDirectory } from "../workbenchDirectory";
import { useCallback, useEffect, useRef, useState } from "react";
import { acceptedTurnId, reportRunResult } from "./workbenchResult";
import {
  readRetry,
  answerGoal,
  stageWorkbenchInput,
  workbenchOptions,
  markSent,
  readHandoff,
} from "./workbenchInput";
import { captureWorkbenchPort, workbenchClient } from "../session-connection";
import { playThemeSound } from "../theme-audio";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";

import { compactOutcomeMessage, compactWasNoop } from "../chat/compactFeedback";
import { externalRuntimeSessionInstructions } from "../../shared/external-runtime-session-instructions.js";
import {
  holdsWorkbenchRoute,
  pendingDesktopModelChoice,
  noteDesktopModelChoice,
  type WorkbenchModelRoute,
} from "./sessionModelRoute";
import { titleFromWire } from "../chat/attachments";

import {
  toCorePermissionMode,
  toExternalRuntimePermission,
  type PermissionMode,
} from "../chat/PermissionPill";
import {
  bucketKey,
  migrateBucketOverride,
  projectBucketSegment as projectBucketSegmentFor,
  type SessionIndex,
} from "../transcripts";
import {
  canSteerQueuedItem,
  clearQueuedInput,
  drainQueuedInput,
  enqueueQueuedInput,
  enqueueSerialTask,
  removeQueuedInputById,
  setQueuedInputUnconfirmed,
  type QueuedInputState,
  type QueuedItem,
  type SerialTaskQueue,
} from "../queuedInput";
import { goalReplyKey } from "../../shared/goal-questions";
import { steerWasNotSent } from "../../shared/agent-delivery";
import { readRunDelivery, reconcileRunDelivery } from "./runDeliveryReconcile";
import { goalQuestionOf } from "../goalClock";
import { resolveStopBucket } from "../stopRouting";
import { runAfterModelSwitch } from "../modelSwitchRun";
import {
  isQuickChatBucket,
  quickChatSessionIdFromBucket,
  type QuickChatSessionRef,
} from "../quickChatSession";
import { browserPartitionForBucket, parsePanelBucket } from "./appUtils";
import { quickChatView } from "./useQuickChatFeed";
import type { ApprovalState } from "../types";
import type { MainChatAction, MainChatLocalMap } from "./mainChatLocal";
import { timePhase } from "../perf";
import type { TrackedProject } from "../projects";
import type { ViewMode, ViewState } from "../view";
import type { ApproveChoice, ApprovePathScope } from "../approvals/approvalDecision";
import { approvalKey } from "../approvals/approvalRecords";
import type { ApprovalRequestEnvelope, InputAttachmentMeta } from "../../preload/types";
import { useToast } from "../ui/ToastProvider";
import { useT } from "../i18n/I18nProvider";
import { parseExternalRuntimeModelKey } from "../../shared/external-runtime-models";
import {
  forgetExternalRuntimeSession,
  noteExternalRuntimeStopped,
  resolveRunSessionId,
  runExternalRuntimeTurn,
} from "../externalRuntimeRun";

export interface RecoveryHeldInput extends QueuedItem {
  /** A cached display record or a launch that may already have been sent. */
  /** Sent before a recovery, its arrival unconfirmed: resent only by hand. */
  manualReviewOnly?: "unconfirmed";
}
type RecoveryHeldState = Record<string, RecoveryHeldInput[]>;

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
    pendingPermissions?: MutableRefObject<Map<string, symbol>>;
    permissionOverrides: Record<string, PermissionMode>;
    setPermissionOverrides: Dispatch<SetStateAction<Record<string, PermissionMode>>>;
    defaultPermissionMode: PermissionMode | null;
    goalOverrides: Record<string, boolean>;
    setGoalOverrides: Dispatch<SetStateAction<Record<string, boolean>>>;
    modelOverrides: Record<string, string>;
    setModelOverrides: Dispatch<SetStateAction<Record<string, string>>>;
    quickChatDefaultModelKey: string | null;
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
    relayingBuckets: Set<string>;
    setRelayingBuckets: Dispatch<SetStateAction<Set<string>>>;
    steeredIdsRef: MutableRefObject<Set<string>>;
    injectedSteerIdsRef: MutableRefObject<Set<string>>;
    downgradeRunQueueRef: MutableRefObject<SerialTaskQueue>;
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
    defaultPermissionMode,
    goalOverrides,
    setGoalOverrides,
    modelOverrides,
    setModelOverrides,
    quickChatDefaultModelKey,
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
    relayingBuckets,
    setRelayingBuckets,
    steeredIdsRef,
    injectedSteerIdsRef,
    downgradeRunQueueRef,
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
      { cancelled: boolean; followUps: Set<string>; cancel?: () => void; discard?: () => void }
    >(),
  );
  const launchVersionsRef = useRef(new Map<string, symbol>());
  const stopping = useRef(
    new Map<string, { launch?: symbol; startedAt?: number; relay: boolean }>(),
  );
  // A refused interrupt leaves the draft queued for the next turn. It must
  // not immediately become a steer into the very run the user tried to stop.
  const failedRelay = useRef(new Set<string>());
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
        external: boolean;
        startedAt: number | undefined;
      }
    >(),
  );
  // Changing the model selects the next turn. Host completion can retire the
  // current turn before its send promise settles, even in the same bucket.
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
  const [heldRecoveryInputs, setHeldRecoveryInputs] = useState<RecoveryHeldState>({});
  const heldRecoveryInputsRef = useRef<RecoveryHeldState>({});
  const holdInputs = (bucket: string, inputs: RecoveryHeldInput[]) => {
    const previous = heldRecoveryInputsRef.current;
    const held = previous[bucket] ?? [];
    const ids = new Set(held.map((item) => item.clientMessageId));
    const fresh = inputs.filter((item) => {
      if (ids.has(item.clientMessageId)) return false;
      ids.add(item.clientMessageId);
      return true;
    });
    if (!fresh.length) return;
    heldRecoveryInputsRef.current = { ...previous, [bucket]: [...held, ...fresh] };
    setHeldRecoveryInputs(heldRecoveryInputsRef.current);
  };
  const beginOutputHistoryRecovery = (bucket = activeBucket): void => {
    stopping.current.delete(bucket);
    failedRelay.current.delete(bucket);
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
      pending.discard?.();
    }
    pendingLaunchesRef.current.delete(bucket);
    const inputs = new Map(
      (queuedInputs[bucket] ?? []).map((item): [string, RecoveryHeldInput] => [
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
    setQueuedInputs((previous) => clearQueuedInput(previous, bucket));
    for (const item of inputs.values()) {
      steeredIdsRef.current.delete(item.id);
      injectedSteerIdsRef.current.delete(item.id);
      goalYieldIdsRef.current.delete(item.id);
    }
    setRelayingBuckets((previous) => {
      const next = new Set(previous);
      next.delete(bucket);
      return next;
    });
    if (engineId) forgetExternalRuntimeSession(engineId);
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
      setBusyForKey(bucket, false);
      if (runningBucketRef.current === bucket) runningBucketRef.current = null;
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
    const all = heldRecoveryInputsRef.current[activeBucket] ?? [];
    const held = all.filter((item) => !item.manualReviewOnly);
    if (!held.length) return;
    heldRecoveryInputsRef.current = {
      ...heldRecoveryInputsRef.current,
      [activeBucket]: all.filter((item) => item.manualReviewOnly),
    };
    setHeldRecoveryInputs(heldRecoveryInputsRef.current);
    setQueuedInputs((previous) =>
      held.reduce(
        (next, item) =>
          enqueueQueuedInput(next, activeBucket, newQueuedId(), item.text, newQueuedId(), item),
        previous,
      ),
    );
  };

  // Queued ids that already asked a running external Goal to yield.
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
      modelQueueRecovery.current.has(bucket) &&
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
    // A choice can answer a running Goal without starting a new turn.
    const key = options.goalReplyKey;
    if (key && recoveryBlocksRef.current.has(bucket))
      throw new Error("Recover the conversation before answering this Goal question.");
    const sessionId = parsePanelBucket(bucket).sessionId;
    const answerRunningGoal = window.codeshell.externalRuntime?.answerRunningGoal;
    if (
      key &&
      options.continueGoal &&
      sessionId &&
      !options.attachments?.length &&
      typeof answerRunningGoal === "function"
    ) {
      const clientMessageId = options.clientMessageId ?? newQueuedId();
      const handled = await answerGoal({
        sessionId,
        projectId: parsePanelBucket(bucket).projectId,
        clientMessageId,
        external: !!parseExternalRuntimeModelKey(route.key),
        answerRunningGoal,
        stillConfirmed,
        invalid: () => options.onUnsent?.(bucket),
        payload: {
          text,
          displayText: options.displayText ?? text,
          goalEnabled: false,
          continueGoal: true,
          goalReplyKey: key,
          suppressGoal: options.suppressGoal,
          attachments: options.attachments,
        },
      });
      if (handled === true) return;
      if (handled === false) throw new Error(t("misc.app.reselectSessionModel"));
      return sendTurn(
        text,
        { ...options, clientMessageId },
        route.key,
        stillConfirmed,
        handled.pending,
      );
    }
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
      onUnsent?: (
        bucket: string,
        clientMessageId?: string,
        hasQueuedFollowUps?: boolean,
      ) => boolean | void;
    },
    sendModelKey: string | null,
    stillConfirmed: (bucket?: string) => boolean,
    answer?: ReturnType<typeof stageWorkbenchInput>,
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
      answer?.discard();
      holdInputs(bucket, [
        {
          id: newQueuedId(),
          text,
          clientMessageId: sendOpts.clientMessageId ?? newQueuedId(),
          attachments: sendOpts.attachments,
          goalReplyKey: sendOpts.goalReplyKey,
          displayText: sendOpts.displayText,
        },
      ]);
      return Promise.resolve();
    }

    const launchVersion = Symbol();
    const ownsCurrentLaunch = () => launchVersionsRef.current.get(bucket) === launchVersion;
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
    const sendPermissionMode = permissionOverrides[overrideBucket] ?? defaultPermissionMode;
    // Answering an existing goal must not consume the ordinary composer's
    // "make this message a new goal" toggle or replace the current objective.
    const sendGoalEnabled =
      !sendOpts.continueGoal && (sendOpts.goalEnabled ?? goalOverrides[overrideBucket] ?? false);
    const clientMessageId = sendOpts.clientMessageId ?? newQueuedId();
    const goalBeforeSend = mainChatRef.current[bucket]?.activeGoal ?? null;
    // A Goal reply that never reached its runtime: the question stays the
    // Host's, and the caller keeps the answer to deliver again.
    const goalReplyUnsent = () => !!sendOpts.continueGoal && ownsCurrentLaunch();
    const displayText = sendOpts.displayText ?? text;
    const inFlightItem: RecoveryHeldInput = {
      id: clientMessageId,
      clientMessageId,
      text,
      displayText,
      goalReplyKey: sendOpts.goalReplyKey,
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
    const externalRuntime = parseExternalRuntimeModelKey(sendModelKey);
    // External provider ids (Codex thread / Claude session) are resume keys,
    // never CodeShell business ids. Always anchor an external run to the stable
    // UI session id; this also self-heals indices polluted by older builds that
    // persisted a provider id from session_started as engineSessionId.
    const engineSessionId = resolveRunSessionId(sid, summary?.engineSessionId, !!externalRuntime);

    const stage = (inputId: string) =>
      port &&
      stageWorkbenchInput(port, targetProjectId, engineSessionId, inputId, !!externalRuntime, {
        text,
        displayText,
        attachments: sendOpts.attachments,
        continueGoal: sendOpts.continueGoal,
        suppressGoal: sendOpts.suppressGoal,
        goalReplyKey: sendOpts.goalReplyKey,
        goalEnabled: sendGoalEnabled,
      });
    const staged = answer ?? stage(clientMessageId);
    launchVersionsRef.current.set(bucket, launchVersion);
    window.codeshell.log("send", {
      textLen: text.length,
      repo: targetProject?.name ?? null,
      bucket,
      engineSessionId,
      clientMessageId,
    });
    setBusyForKey(bucket, true);
    inFlightInputsRef.current.set(launchVersion, {
      bucket,
      item: inFlightItem,
      engineSessionId,
      external: !!externalRuntime,
      startedAt: busySinceRef.current.get(bucket),
    });
    runningBucketRef.current = bucket;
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
    const sessionContextKey = externalRuntime
      ? externalRuntimeSessionInstructions(
          engineSessionId,
          opts.sessionBrief,
          opts.sessionMessageTargets,
        )
      : undefined;
    // v3 takes settings from the registered row. Only an explicit local
    // choice can edit it. Never publish cached UI defaults over Host settings.
    const permissionEdit = preferences.pendingPermissions?.current.get(bucket);
    const modelEdit = pendingDesktopModelChoice(bucket, sendModelKey);

    let routeRevoked = false;
    let inputSubmitted = false;
    let startupFailed = false;
    const pendingLaunch = {
      cancelled: false,
      followUps: new Set<string>(),
      discard: staged?.discard,
      cancel: () => staged?.unsent(),
    };
    const verifyTarget = () => {
      if (pendingLaunch.cancelled || !ownsCurrentLaunch()) throw new Error("Launch cancelled");
      port?.verify();
      staged?.verify();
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
      if (port) {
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
      }
    };
    const publishInput = () => {
      pendingLaunchesRef.current.delete(bucket);
      // Until the first submission, a materialized draft has no Host
      // transcript. Binding earlier starts a handoff read for a nonexistent
      // Session, which can block the very submission that creates it.
      if (port && firstRun && !externalRuntime)
        retireRegistration = port.onRegistered(engineSessionId, bind);
      else bind();
      if (opts.goal) setGoalOverrides((prev) => ({ ...prev, [bucket]: false }));
      inFlightItem.manualReviewOnly = "unconfirmed";
      staged?.posted((!!externalRuntime || !firstRun) && !opts.goal && !sendOpts.goalReplyKey);
      markSent(bucket, engineSessionId, opts);
      playThemeSound("send");
      inputSubmitted = true;
    };
    const restoreUnsentInput = () => {
      const owner = workbenchDirectory
        .project(targetProjectId)
        .sessions.find((entry) => entry.id === sid);
      if (!owner || owner.archived) return;
      const restored = sendOpts.onUnsent?.(
        bucket,
        clientMessageId,
        startupFailed && pendingLaunch.followUps.size > 0,
      );
      if ((!sendOpts.onUnsent || restored === false) && !sendOpts.continueGoal)
        returnToQueue(bucket, [inFlightItem]);
    };
    pendingLaunchesRef.current.set(bucket, pendingLaunch);
    const startRun = Promise.resolve().then(async () => {
      if (pendingLaunch.cancelled || !ownsCurrentLaunch()) return null;

      verifyTarget();
      // External runtimes have no effort channel yet: refuse with the exact reason.
      if (externalRuntime && sendModelKey !== null && sendEffort)
        throw new Error(t("misc.app.effortUnsupported", { effort: sendEffort }));
      if (port && !firstRun && (modelEdit || permissionEdit)) {
        await port.configure(engineSessionId, targetProjectId, {
          ...(modelEdit && { model: modelEdit, effort: sendEffort ?? null }),
          ...(permissionEdit && { permission: opts.permissionMode ?? null }),
        });
        verifyTarget();
        if (
          permissionEdit &&
          preferences.pendingPermissions?.current.get(bucket) === permissionEdit
        )
          preferences.pendingPermissions.current.delete(bucket);
      }
      return externalRuntime && sendModelKey !== null
        ? runExternalRuntimeTurn({
            sessionId: engineSessionId,
            // `opts.cwd` is the same value the native path sends to agent/run.
            cwd: opts.cwd ?? "",
            modelKey: sendModelKey,
            text,
            clientMessageId,
            attachments: opts.attachments,
            ...toExternalRuntimePermission(opts.permissionMode),
            hasGoal: hasActiveGoal,
            goalReplyKey: sendOpts.goalReplyKey,
            ...(opts.goal !== undefined ? { goal: opts.goal } : {}),
            ...(opts.disableGoal !== undefined ? { disableGoal: opts.disableGoal } : {}),
            initialContext:
              port && !firstRun
                ? await readHandoff(port, targetProjectId, engineSessionId, clientMessageId)
                : undefined,
            sessionContextKey,
            // Main pins and resolves the Profile; its role text no longer rides
            // in renderer-built instructions.
            ...(opts.workspaceProfile ? { workspaceProfile: opts.workspaceProfile } : {}),
            ...(opts.profileChoice ? { profileChoice: opts.profileChoice } : {}),
            runtime: {
              start: (payload) => {
                verifyTarget();
                return window.codeshell.externalRuntime.start({
                  ...payload,
                  ...(firstRun && opts.sessionBrief && { sessionBrief: opts.sessionBrief }),
                });
              },
              send: (payload) => {
                // A successful external start has already registered the
                // conversation, including when Stop arrived during startup.
                port?.verify();
                if (port && pendingLaunch.cancelled) bind();
                verifyTarget();
                publishInput();
                return window.codeshell.externalRuntime.send(
                  port ? { ...payload, projectId: targetProjectId } : payload,
                );
              },
            },
          })
        : runAfterModelSwitch({
            sessionId: engineSessionId,
            model: sendModelKey,
            text,
            opts,
            run: (input, options) => {
              verifyTarget();
              publishInput();
              return window.codeshell.run(input, options);
            },
          });
    });
    return startRun
      .then(async (r) => {
        const rejected = r?.reason === "input_rejected";
        if (rejected && staged) {
          // The Host keeps this refusal under the input's identity. Trying
          // again is a new input, even if Stop already retired this launch.
          staged.discard();
          if (!recoveryBlocksRef.current.has(bucket)) stage(newQueuedId())?.unsent();
        }
        if (pendingLaunch.cancelled || !ownsCurrentLaunch()) return;
        if (staged && !inputSubmitted) throw new Error("Launch not submitted");
        if (routeRevoked) throw new Error(t("misc.app.reselectSessionModel"));
        const turnId = acceptedTurnId(r);
        const launched = inFlightInputsRef.current.get(launchVersion);
        // The turn may have ended before its acceptance was read.
        const running =
          turnId !== undefined &&
          busySinceRef.current.has(bucket) &&
          busySinceRef.current.get(bucket) === launched?.startedAt;
        const ended = running ? untilTurnEnds(bucket, turnId) : undefined;
        if (staged && !rejected) {
          if (
            r?.reason === "external_runtime_error" &&
            readRunDelivery(r.text, clientMessageId) === "not_sent"
          )
            throw Error(r.text);
          if (r?.reason === "external_runtime_error" || r?.reason === "replay_incomplete")
            staged.unknown();
          else staged.accepted();
        }
        if (pendingLaunchesRef.current.get(bucket) === pendingLaunch) {
          if (!inputSubmitted && r && "startupFailed" in r && r.startupFailed === true) {
            startupFailed = true;
            throw new Error(r.text?.replace(/^ERROR:\s*/, "") || t("misc.app.requestRejected"));
          }
          pendingLaunchesRef.current.delete(bucket);
        }
        if (ended) {
          window.codeshell.log("run.accepted", { bucket, turnId });
          reportRunResult(r, sendOpts.continueGoal, t, toast);
          const stopChecking =
            port &&
            checkTurnAfterReconnect(port, targetProjectId, engineSessionId, () => {
              if (acceptedTurn(bucket) === turnId) setBusyForKey(bucket, false);
            });
          await ended;
          stopChecking?.();
          if (ownsCurrentLaunch() && runningBucketRef.current === bucket)
            runningBucketRef.current = null;
          return;
        }
        // Belt-and-braces: clear busy for THIS run's bucket even if the
        // stream never delivered turn_complete (e.g. error in setup, or
        // the worker shutdown before flushing the event). Use the closed-
        // over `bucket`, not runningBucketRef — concurrent sends may have
        // moved the ref by the time we resolve.
        setBusyForKey(bucket, false);
        if (runningBucketRef.current === bucket) {
          runningBucketRef.current = null;
        }
        window.codeshell.log("run.resolved", {
          bucket,
          result: r as unknown as Record<string, unknown>,
        });
        reportRunResult(r, sendOpts.continueGoal, t, toast);
      })
      .catch(async (err) => {
        if (pendingLaunch.cancelled || !ownsCurrentLaunch()) return;
        if (pendingLaunchesRef.current.get(bucket) === pendingLaunch) {
          pendingLaunchesRef.current.delete(bucket);
        }
        if (staged) {
          const unsent = !inputSubmitted || readRunDelivery(err, clientMessageId) === "not_sent";
          if (unsent) staged.unsent();
          else staged.unknown();
          setBusyForKey(bucket, false);
          if (runningBucketRef.current === bucket) runningBucketRef.current = null;
          if (unsent && sendOpts.continueGoal) throw err;
          return;
        }
        // Put the confirmed unsent head back before the queue can observe idle.
        if (routeRevoked || startupFailed || (port && !inputSubmitted)) restoreUnsentInput();
        const delivery =
          inputSubmitted && !externalRuntime && readRunDelivery(err, clientMessageId);
        if (delivery) {
          const scope = {
            delivery,
            bucket,
            sessionId: engineSessionId,
            clientMessageId,
            current: () => !pendingLaunch.cancelled && ownsCurrentLaunch(),
            setBusyForKey,
            runningBucketRef,
            toast,
            t,
          };
          if ((await reconcileRunDelivery(scope)) && goalReplyUnsent()) throw err;
          return;
        }
        // Server crashed / RPC rejected / non-abort error. Without this
        // the run promise silently rejects, busy never clears, and the
        // composer stays disabled until the user reloads. Cancellation
        // is now reported via a successful RunResult with reason
        // "aborted_streaming" (see protocol/server.ts), so anything
        // reaching here is a real failure worth logging.
        setBusyForKey(bucket, false);
        if (runningBucketRef.current === bucket) {
          runningBucketRef.current = null;
        }
        // Claimed initialization failures reject RPC after publishing a durable
        // terminal. This exact launch already rendered its error/cancellation,
        // including Stop from another window. Older runs cannot cover a new RPC failure.
        window.codeshell.log("run.rejected", {
          bucket,
          error: String((err as Error)?.message ?? err),
        });
        if (routeRevoked) {
          toast({ message: t("misc.app.reselectSessionModel"), variant: "error" });
          if (sendOpts.continueGoal) throw err;
          return;
        }
        playThemeSound("error");
        const detail = String((err as Error)?.message ?? err) || t("misc.app.requestRejected");
        toast({ message: detail, variant: "error" });
        if ((startupFailed && sendOpts.continueGoal) || goalReplyUnsent()) throw err;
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
    if ((!prompt && attachments.length === 0) || session.status !== "ready") return;

    const bucket = session.bucket;
    const launchVersion = Symbol();
    launchVersionsRef.current.set(bucket, launchVersion);
    const engineSessionId = session.sessionId;
    const clientMessageId = newQueuedId();
    const sendPermissionMode =
      permissionOverrides[bucket] ??
      permissionOverrides[session.ownerBucket] ??
      defaultPermissionMode ??
      "default";
    const configuredModelKey = modelOverrides[bucket];
    const sendModelKey =
      configuredModelKey && !parseExternalRuntimeModelKey(configuredModelKey)
        ? configuredModelKey
        : quickChatDefaultModelKey;
    const cwd = session.cwd ?? noRepoCwdRef.current ?? undefined;
    const opts: {
      cwd?: string;
      projectId?: string;
      sessionId: string;
      bucket: string;
      browserPartition: string;
      permissionMode?: ReturnType<typeof toCorePermissionMode>;
      behaviorMode?: "quickChatRestricted";
      quickChatClaimId: string;
      clientMessageId: string;
      attachments?: InputAttachmentMeta[];
    } = {
      sessionId: engineSessionId,
      bucket,
      browserPartition: browserPartitionForBucket(bucket),
      clientMessageId,
      behaviorMode: "quickChatRestricted",
      quickChatClaimId: session.creationNonce,
    };
    if (cwd) opts.cwd = cwd;
    const quickChatProjectId = parsePanelBucket(session.ownerBucket).projectId;
    if (quickChatProjectId) opts.projectId = quickChatProjectId;
    if (attachments.length > 0) opts.attachments = attachments;
    if (sendPermissionMode !== null) {
      opts.permissionMode = toCorePermissionMode(sendPermissionMode);
    }

    // Like the main chat, the input shows at once through the Session client
    // and stays there, with a retry, if it never reached the Host.
    let staged: ReturnType<typeof stageWorkbenchInput> | undefined;
    try {
      const port = captureWorkbenchPort();
      staged =
        port &&
        stageWorkbenchInput(
          port,
          quickChatProjectId ?? null,
          engineSessionId,
          clientMessageId,
          false,
          {
            text: prompt,
            displayText: sendOpts.displayText ?? prompt,
            ...(attachments.length > 0 ? { attachments } : {}),
            goalEnabled: false,
          },
        );
    } catch (error) {
      toast({ message: String((error as Error)?.message ?? error), variant: "error" });
      return;
    }
    setBusyForKey(bucket, true);
    runningBucketRef.current = bucket;
    engineToBucketRef.current.set(engineSessionId, bucket);
    window.codeshell.registerBrowserSessionBucket({
      sessionId: engineSessionId,
      bucket,
      partition: browserPartitionForBucket(bucket),
    });
    if (cwd && attachments.length > 0) {
      void window.codeshell
        .markAttachmentsSent({
          cwd,
          sessionId: engineSessionId,
          attachments,
          quickChatClaimId: session.creationNonce,
        })
        .catch((err) => {
          window.codeshell.log("quick_chat.attachments.mark_sent_failed", {
            bucket,
            error: String((err as Error)?.message ?? err),
          });
        });
    }

    const isLiveGeneration = (): boolean =>
      launchVersionsRef.current.get(bucket) === launchVersion &&
      Object.values(quickChatSessionsRef.current).some(
        (liveSession) =>
          liveSession.sessionId === engineSessionId &&
          liveSession.creationNonce === session.creationNonce,
      );

    playThemeSound("send");
    staged?.posted();
    void runAfterModelSwitch({
      sessionId: engineSessionId,
      model: sendModelKey,
      text: prompt,
      opts,
      run: window.codeshell.run,
    })
      .then((r) => {
        staged?.accepted();
        if (!isLiveGeneration()) return;
        setBusyForKey(bucket, false);
        if (runningBucketRef.current === bucket) {
          runningBucketRef.current = null;
        }
        window.codeshell.log("quick_chat.run.resolved", {
          bucket,
          sessionId: engineSessionId,
          result: r as unknown as Record<string, unknown>,
        });
        const result = r as { reason?: string; text?: string } | null;
        const reason = result?.reason;
        if (reason === "image_error" || reason === "model_error" || reason === "prompt_too_long") {
          playThemeSound("error");
          const detail = result?.text?.replace(/^ERROR:\s*/, "") || t("misc.app.requestRejected");
          toast({ message: detail, variant: "error" });
        }
      })
      .catch((err) => {
        staged?.unknown();
        if (!isLiveGeneration()) return;
        playThemeSound("error");
        setBusyForKey(bucket, false);
        if (runningBucketRef.current === bucket) {
          runningBucketRef.current = null;
        }
        window.codeshell.log("quick_chat.run.rejected", {
          bucket,
          sessionId: engineSessionId,
          error: String((err as Error)?.message ?? err),
        });
        const detail = String((err as Error)?.message ?? err) || t("misc.app.requestRejected");
        toast({ message: detail, variant: "error" });
      });
  };

  // setCompactingForKey replaces this set and schedules a render on both RPC outcomes.
  const compactingBuckets = compactingBucketsRef.current;

  // Answer the open question first. A requested relay merges the remaining
  // follow-ups; otherwise those messages each get their own turn.
  // The turn an unconfirmed steer was sent into has ended. Taking the entry back
  // proves it was never delivered; anything else leaves the decision to the user.
  const settlingSteersRef = useRef(new Set<string>());
  const settleUnconfirmedSteers = (bucket: string): boolean => {
    const waiting = (queuedInputs[bucket] ?? []).filter(
      (item) => item.unconfirmed && steeredIdsRef.current.has(item.id),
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
      };
      void Promise.resolve(engineSessionId && window.codeshell.unsteer(engineSessionId, id)).then(
        (reply) =>
          settle(!!reply && (reply.result as { removed?: boolean } | undefined)?.removed === true),
        () => settle(false),
      );
    }
    return waiting.length > 0;
  };

  const resendUnconfirmedInput = (id: string): void => {
    // Same message identity: the Host and Core ignore it if it did arrive.
    steeredIdsRef.current.delete(id);
    setQueuedInputs((prev) => setQueuedInputUnconfirmed(prev, activeBucket, id, false));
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
    if (settleUnconfirmedSteers(bucket)) return;
    const isRelay = relayingBuckets.has(bucket) && !modelQueueRecovery.current.has(bucket);
    // An unconfirmed message waits for the user; it neither blocks nor joins the rest.
    const entries = (queuedInputs[bucket] ?? []).filter((entry) => !entry.unconfirmed);
    const item = entries[0];
    // A yield belongs to the turn that is ending. Remaining messages also need
    // to be able to yield the next turn (including one started by a Goal reply).
    for (const entry of entries) goalYieldIdsRef.current.delete(entry.id);
    if (isRelay && (!item?.goalReplyKey || entries.length === 1)) {
      setRelayingBuckets((prev) => {
        if (!prev.has(bucket)) return prev;
        const n = new Set(prev);
        n.delete(bucket);
        return n;
      });
    }
    if (item?.goalReplyKey) {
      if (dispatchedGoalAnswers.current.has(item)) return;
      dispatchedGoalAnswers.current.add(item);
      setQueuedInputs((previous) => removeQueuedInputById(previous, bucket, item.id));
      const goal = mainChatRef.current[bucket]?.activeGoal ?? null;
      if (goalReplyKey(goal, goalQuestionOf(goal)?.text) === item.goalReplyKey) {
        // Never merge consent with other queued text, even on an interrupt-and-send.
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
    if (isRelay) {
      const { text, displayText, attachments, ids } = drainQueuedInput(
        { [bucket]: entries },
        bucket,
      );
      ids.forEach((id) => {
        steeredIdsRef.current.delete(id);
        injectedSteerIdsRef.current.delete(id);
      });
      const sentIds = new Set(ids);
      setQueuedInputs((prev) => removeQueuedInputById(prev, bucket, sentIds));
      if (text !== null)
        void submitInput(text, {
          bucket,
          attachments,
          displayText,
          onUnsent: () => returnToQueue(bucket, entries),
        });
      return;
    }
    if (!item || injectedSteerIdsRef.current.has(item.id)) return;
    // The turn ended (busy→false). If this entry was already auto-steered into
    // the engine but the turn finished BEFORE consuming it (no steer_injected),
    // the entry is stranded in steerQueueBySid and would be eaten by the next
    // run — re-sending it here as a fresh run would then double (one send +
    // one leftover steer_injected). Revoke the stale steer first, so this
    // send() is the single source. (cancel/turn-end does NOT clear the steer
    // queue — same seam as the relay path's revokeSteeredForRelay.)
    if (steeredIdsRef.current.has(item.id)) {
      // Same as the steer path above: resolve from bucket so we revoke the
      // stale steer on THIS session's engine, not runningBucketRef's.
      const engineSessionId = resolveEngineSessionIdForBucket(bucket);
      if (engineSessionId) void window.codeshell.unsteer(engineSessionId, item.id);
      steeredIdsRef.current.delete(item.id);
    }
    injectedSteerIdsRef.current.delete(item.id);
    setQueuedInputs((prev) => removeQueuedInputById(prev, bucket, item.id));
    if (item.text || (item.attachments?.length ?? 0) > 0) {
      void submitInput(item.text, {
        bucket,
        clientMessageId: item.clientMessageId,
        attachments: item.attachments,
        displayText: item.displayText,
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
    if (!queued || queued.length === 0) return;

    if (busy) {
      // A relay (打断重发) was requested for this bucket: don't steer — the abort
      // is in flight and the !busy branch will drain+re-send once it lands.
      if (
        relayingBuckets.has(activeBucket) ||
        failedRelay.current.has(activeBucket) ||
        modelQueueRecovery.current.has(activeBucket)
      )
        return;
      // External runtimes yield at a provider-turn boundary (handled for all buckets below).
      const route = workbenchModelRoute(activeBucket);
      if (
        "reason" in route ||
        parseExternalRuntimeModelKey(route.key) ||
        executingTurn(activeBucket)?.external
      )
        return;
      // Step-gap steering (默认, 不打断): hand each not-yet-sent queued draft to
      // the engine, which splices it into the running turn at its NEXT step
      // boundary. The item STAYS in the panel (visible + revocable) — it's only
      // removed when the engine's steer_injected event confirms it, at which
      // point it renders as a user bubble. Send each id exactly once.
      //
      // Resolve the engine session from activeBucket (the bucket this effect
      // operates on), NOT resolveActiveEngineSessionId() — the latter prefers
      // runningBucketRef, which points at the LAST-started run. With two busy
      // sessions (B started after A, user switches back to A and queues), that
      // would steer A's text into B's engine session (cross-session串投).
      const engineSessionId = resolveEngineSessionIdForBucket(activeBucket);
      if (!engineSessionId) return; // run starting up; re-fires once it resolves
      const bucket = activeBucket;
      for (const item of queued) {
        if (
          item.unconfirmed ||
          injectedSteerIdsRef.current.has(item.id) ||
          steeredIdsRef.current.has(item.id)
        ) {
          continue;
        }
        if (!canSteerQueuedItem(item)) {
          break;
        }
        steeredIdsRef.current.add(item.id);
        void window.codeshell
          .steer(engineSessionId, item.text, item.id, item.clientMessageId, item.attachments)
          .then((res) => {
            const accepted = (res as { result?: { accepted?: boolean } })?.result?.accepted;
            if (accepted !== false) return;
            if (!steeredIdsRef.current.has(item.id)) return;
            void enqueueSerialTask(downgradeRunQueueRef.current, async () => {
              if (!steeredIdsRef.current.has(item.id)) return;
              steeredIdsRef.current.delete(item.id);
              injectedSteerIdsRef.current.delete(item.id);
              if (modelErrorFor(bucket) || modelQueueRecovery.current.has(bucket)) return;
              setQueuedInputs((prev) => removeQueuedInputById(prev, bucket, item.id));
              window.codeshell.log("steer.idle_downgrade.run_started", {
                bucket,
                engineSessionId,
                steerId: item.id,
                clientMessageId: item.clientMessageId,
              });
              await submitInput(item.text, {
                bucket,
                clientMessageId: item.clientMessageId,
                attachments: item.attachments,
                displayText: item.displayText,
                onUnsent: () => returnToQueue(bucket, [item]),
              });
            });
          })
          .catch((err) => {
            if (steerWasNotSent(err)) steeredIdsRef.current.delete(item.id);
            else if (steeredIdsRef.current.has(item.id))
              setQueuedInputs((prev) => setQueuedInputUnconfirmed(prev, bucket, item.id, true));
            window.codeshell.log("steer.enqueue_failed", {
              bucket,
              engineSessionId,
              steerId: item.id,
              clientMessageId: item.clientMessageId,
              error: String((err as Error)?.message ?? err),
            });
          });
      }
      return;
    }

    // !busy: no live run in the viewed conversation; send its next queued turn.
    sendNextQueued(activeBucket);
  }, [
    busy,
    activeBucket,
    activeSessionId,
    queuedInputs,
    relayingBuckets,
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
      if (!parsePanelBucket(bucket).sessionId) continue;
      sendNextQueued(bucket);
      return; // one bucket per pass: its queue update re-runs this effect
    }
  }, [
    activeBucket,
    busyKeys,
    queuedInputs,
    relayingBuckets,
    compactingBuckets,
    modelOverrides,
    workbenchModelRoute,
    modelQueueRelease,
  ]);

  useEffect(() => {
    for (const bucket of failedRelay.current) {
      if (!busyKeys.has(bucket) || !queuedInputs[bucket]?.length)
        failedRelay.current.delete(bucket);
    }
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
      bucket?: string;
      clientMessageId?: string;
      attachments?: InputAttachmentMeta[];
      displayText?: string;
      goalReplyKey?: string;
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
        },
      ]);
      return;
    }
    // No optimistic right-side bubble here. A queued draft lives ONLY in the
    // left waiting panel (enqueueQueuedInput) until the engine consumes it and
    // echoes steer_injected — the reducer then appends the real user bubble
    // (types.ts steer_injected fallback). This matches Codex (queued = not
    // shown in the feed; shown only once actually injected). The optimistic
    // bubble was a workaround for TurnProcessGroupCard's missing user branch,
    // now fixed, so it's no longer needed.
    if (attachments.length > 0) {
      toast({ message: t("chat.queue.attachmentsDeferred") });
    }
    const preservingOrder = modelQueueRecovery.current.has(bucket);
    // A follow-up and start failure can arrive before React commits the queue.
    pendingLaunchesRef.current.get(bucket)?.followUps.add(id);
    setQueuedInputs((prev) => {
      if (preservingOrder && prev[bucket]?.some((item) => item.clientMessageId === clientMessageId))
        return prev;
      return enqueueQueuedInput(prev, bucket, id, trimmed, clientMessageId, {
        goalReplyKey: queueOpts.goalReplyKey,
        attachments,
        displayText,
      });
    });
  };

  // Before a relay (打断重发) aborts + re-sends the queue as a fresh run, revoke
  // every queued draft that was ALREADY auto-steered into the engine. Otherwise
  // the leftover steer entries survive the abort and get consumed by the new
  // run → the same text lands twice (one relay re-send + one steer_injected).
  // This is the queue↔relay seam: cancel() does not clear steerQueueBySid.
  const revokeSteeredForRelay = (bucket: string = activeBucket): void => {
    const engineSessionId = resolveEngineSessionIdForBucket(bucket);
    if (!engineSessionId) return;
    for (const item of queuedInputs[bucket] ?? []) {
      if (item.unconfirmed || !steeredIdsRef.current.has(item.id)) continue;
      void window.codeshell.unsteer(engineSessionId, item.id);
      steeredIdsRef.current.delete(item.id);
    }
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
    revokeSteeredForRelay(bucket);
    setQueuedInputs((prev) =>
      enqueueQueuedInput(prev, bucket, newQueuedId(), text, forceOpts.clientMessageId, {
        attachments: forceOpts.attachments,
        displayText: forceOpts.displayText,
      }),
    );
    setRelayingBuckets((prev) => new Set(prev).add(bucket));
    stop(bucket, { relay: true });
  };

  const clearActiveQueuedInput = (): void => {
    const ids = (queuedInputs[activeBucket] ?? [])
      .filter((item) => !item.goalReplyKey)
      .map((item) => item.id);
    const clearedIds = new Set(ids);
    setQueuedInputs((prev) => removeQueuedInputById(prev, activeBucket, clearedIds));
    const engineSessionId = resolveEngineSessionIdForBucket(activeBucket);
    const pending = pendingLaunchesRef.current.get(activeBucket);
    ids.forEach((id) => {
      pending?.followUps.delete(id);
      const steered = steeredIdsRef.current.delete(id);
      injectedSteerIdsRef.current.delete(id);
      // As for single-item removal, drafts held for compaction are local.
      if (steered && engineSessionId) void window.codeshell.unsteer(engineSessionId, id);
    });
  };

  const removeActiveQueuedInput = (id: string): void => {
    const item = queuedInputs[activeBucket]?.find((entry) => entry.id === id);
    if (!item) return;
    const bucket = activeBucket;
    // Drop BY ID, not index — the queue may shift between click and the async
    // unsteer reply (another item could inject/remove meanwhile).
    const drop = (): void => {
      pendingLaunchesRef.current.get(bucket)?.followUps.delete(item.id);
      steeredIdsRef.current.delete(item.id);
      injectedSteerIdsRef.current.delete(item.id);
      setQueuedInputs((prev) => removeQueuedInputById(prev, bucket, item.id));
    };
    const engineSessionId = resolveEngineSessionIdForBucket(bucket);
    if (!engineSessionId || !steeredIdsRef.current.has(item.id)) {
      // Never steered (idle queue) — safe to drop immediately.
      drop();
      return;
    }
    // Already steered: ask the engine to revoke. If it was already consumed
    // (removed === false) leave the panel entry — its steer_injected event will
    // turn it into a bubble shortly (静默, no error). rpc() resolves the whole
    // {id, result} envelope, so the flag is at .result.removed.
    void window.codeshell.unsteer(engineSessionId, item.id).then((res) => {
      const removed = (res as { result?: { removed?: boolean } })?.result?.removed;
      // An unconfirmed entry may never have arrived, so no later event would remove it.
      if (removed !== false || item.unconfirmed) drop();
    });
  };

  // 全部引导(打断重发): abort the current turn and re-send the WHOLE queued draft
  // merged into one message. Same relay-abort semantics as forceSend — the
  // queue stays put; the !busy auto-send effect drains it as a relay re-send
  // once the abort lands. (Non-interrupting step-boundary injection is now the
  // QUEUE's default — see the auto-send effect — so this button is the explicit
  // INTERRUPT entry, matching the composer 引导 button.)
  const guideActiveQueuedInput = (): void => {
    if (
      compactingBucketsRef.current.has(activeBucket) ||
      recoveryBlocksRef.current.has(activeBucket)
    )
      return;
    const queued = queuedInputs[activeBucket];
    if (!queued || queued.length === 0) return;
    if (modelQueueRecovery.current.has(activeBucket)) {
      if (modelQueueBlocked(activeBucket))
        toast({ message: t("misc.app.reselectSessionModel"), variant: "error" });
      return;
    }
    revokeSteeredForRelay();
    setRelayingBuckets((prev) => new Set(prev).add(activeBucket));
    stop(activeBucket, { relay: true });
  };

  const stop = (bucketOverride?: string, opts?: { relay?: boolean }): void => {
    // Guard: when wired as a click handler (onClick={stop}) React passes the
    // MouseEvent as the first arg. Only honor a real string override; anything
    // else falls through to the running/active bucket. Without this the event
    // object reaches `bucket.indexOf` and throws — silently breaking Stop.
    const override = typeof bucketOverride === "string" ? bucketOverride : undefined;
    // opts.relay = 引导打断 (handoff to a queued re-send). The compact stopped
    // status preserves the interrupted turn's elapsed time and expanded output;
    // the relayingBuckets marker set by the caller keeps
    // liveTurnActive lit across the cancel→re-send gap. Keep an external
    // Goal active through the interrupt.
    // The composer Stop button belongs to the VIEWED conversation (its
    // visibility is busy=busyKeys.has(activeBucket)), so default to activeBucket
    // — NOT the global runningBucket ref, which points at whichever conversation
    // sent last and would abort the wrong one when two run concurrently.
    const bucket = resolveStopBucket(override, activeBucket, runningBucketRef.current);
    if (!bucket) return;
    const startedAt = busySinceRef.current.get(bucket);
    const launch = launchVersionsRef.current.get(bucket);
    const previous = stopping.current.get(bucket);
    if (previous && previous.launch === launch && previous.startedAt === startedAt) {
      if (opts?.relay) previous.relay = true;
      return;
    }
    const pendingLaunch = pendingLaunchesRef.current.get(bucket);
    if (pendingLaunch) {
      // Neither runtime has received this input. Its final pre-send check
      // observes cancelled, so no Session-wide cancellation is needed.
      pendingLaunch.cancelled = true;
      pendingLaunch.cancel?.();
      pendingLaunchesRef.current.delete(bucket);
      launchVersionsRef.current.delete(bucket);
      setBusyForKey(bucket, false);
      if (runningBucketRef.current === bucket) runningBucketRef.current = null;
      return;
    }
    const engineSessionId = resolveEngineSessionIdForBucket(bucket);
    window.codeshell.log("stop.click", { bucket, engineSessionId });
    const attempt = { launch, startedAt, relay: !!opts?.relay };
    stopping.current.set(bucket, attempt);
    const quickChat = isQuickChatBucket(bucket);
    // The run is the Session's latest turn, as the shared client holds it: the
    // selected view for the main chat, the watched view for a quick chat.
    const latestTurn = () => {
      if (!engineSessionId) return undefined;
      if (quickChat) return quickChatView(engineSessionId)?.state.turns.at(-1);
      const client = workbenchClient();
      return client?.selectedSessionId === engineSessionId
        ? client.current?.state.turns.at(-1)
        : undefined;
    };
    const turn = latestTurn();
    // Without a live turn on screen (still starting), Stop means the Session.
    const target = turn?.status === "inProgress" ? turn.turnId : undefined;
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
        const reply = await window.codeshell.cancel(
          engineSessionId,
          opts?.relay || target
            ? {
                ...(opts?.relay && { keepGoal: true }),
                ...(target && { expectedRunId: target }),
              }
            : undefined,
        );
        // Preload returns undefined only when the external Host handled
        // the interrupt. Native cancellation returns a JSON-RPC envelope.
        if (reply !== undefined) {
          const result = reply.result as { ok?: boolean; stopped?: boolean } | undefined;
          if (reply.error || result?.ok !== true || result.stopped === false)
            throw new Error("Stop was not confirmed");
        }
      } catch {
        if (!stillCurrent()) return;
        if (attempt.relay) {
          failedRelay.current.add(bucket);
          setRelayingBuckets((prev) => {
            const next = new Set(prev);
            next.delete(bucket);
            return next;
          });
        }
        toast({ message: t("misc.app.stopUnconfirmed"), variant: "error" });
        return;
      }
      if (!stillCurrent()) return;
      // Only a confirmed Stop retires the launch. Keep the route so its
      // final usage and delayed output can still reach the original turn.
      launchVersionsRef.current.delete(bucket);
      setBusyForKey(bucket, false);
      if (runningBucketRef.current === bucket) runningBucketRef.current = null;
      // The Host writes the interrupted turn.
    };
    void cancel().finally(() => {
      if (stopping.current.get(bucket) === attempt) stopping.current.delete(bucket);
    });
  };

  // A Panel App submission may replace a session's external runtime from main.
  // Drop this renderer's "already started" binding so its next chat send asks
  // main again instead of sending into a runtime configured by someone else.
  // Optional chaining only because renderer tests stub window.codeshell partially.
  useEffect(
    () =>
      window.codeshell.externalRuntime?.onSessionState?.(({ sessionId, active }) => {
        if (!active) noteExternalRuntimeStopped(sessionId);
      }),
    [],
  );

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
      const { projectBucketSegment, projectId, sessionId: uiSessionId } = parsePanelBucket(bucket);
      const route = workbenchModelRoute(bucket);
      // Provider thread ids are resume keys, never CodeShell session ids. This
      // also self-heals legacy indices that persisted a Codex/Claude id in the
      // old engineSessionId slot: Stop, Panel Apps and host routing all stay on
      // the stable UI session identity while an external model is selected.
      if (uiSessionId && "key" in route && parseExternalRuntimeModelKey(route.key))
        return uiSessionId;
      const summary = uiSessionId
        ? (sessionIndices[projectBucketSegment]?.sessions.find((s) => s.id === uiSessionId) ??
          workbenchDirectory.project(projectId).sessions.find((s) => s.id === uiSessionId))
        : undefined;
      return summary?.engineSessionId ?? uiSessionId ?? undefined;
    },
    [workbenchModelRoute, sessionIndices, executingTurn, engineToBucketRef],
  );

  // A queued answer still asks its original provider to yield when the user
  // switches Sessions before this effect runs. An external provider cannot
  // splice input into its active turn; releaseIdle also wakes a lingering CLI.
  useEffect(() => {
    for (const bucket of busyKeys) {
      if (
        recoveryBlocksRef.current.has(bucket) ||
        relayingBuckets.has(bucket) ||
        failedRelay.current.has(bucket) ||
        !queuedInputs[bucket]?.length
      )
        continue;
      const route = workbenchModelRoute(bucket);
      if (
        modelErrorFor(bucket, route) ||
        "reason" in route ||
        !(executingTurn(bucket)?.external ?? parseExternalRuntimeModelKey(route.key))
      )
        continue;
      const fresh = queuedInputs[bucket]!.filter((item) => !goalYieldIdsRef.current.has(item.id));
      const engineSessionId = resolveEngineSessionIdForBucket(bucket);
      if (!engineSessionId || !fresh.length) continue;
      for (const item of fresh) goalYieldIdsRef.current.add(item.id);
      void window.codeshell.externalRuntime?.yieldGoal?.(engineSessionId).catch((err) => {
        window.codeshell.log("goal.yield_failed", { bucket, engineSessionId, error: String(err) });
      });
    }
  }, [
    busyKeys,
    queuedInputs,
    relayingBuckets,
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
    if ("key" in route && parseExternalRuntimeModelKey(route.key)) {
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
      .then((result) => {
        const data = result.data;
        if (compactWasNoop(data)) {
          toast({
            message: compactOutcomeMessage(data, t, lang),
            variant: "success",
          });
          return;
        }
        // Host lowers the live context reading from the compaction's own event.
      })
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
    (opts: {
      addTurns?: number;
      addStopBlocks?: number;
      addTokenBudget?: number;
      addTimeBudgetMs?: number;
    }): void => {
      const engineSessionId = resolveEngineSessionIdForBucket(activeBucket);
      if (!engineSessionId) return;
      void window.codeshell
        .goalExtend(engineSessionId, opts)
        .catch((e) => window.codeshell.log("goal.extend.failed", { error: String(e) }));
    },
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
      if (response?.error) throw new Error(response.error.message);
      // The Host logs the accepted decision; the approvals page reads it from there.
      timePhase("approval.decide", () => {
        acknowledgedApprovalKeysRef.current.add(key);
        setApprovalQueue((current) => current.filter((entry) => approvalKey(entry) !== key));
      });
      // Mirroring is best-effort after acceptance; a disconnected mobile peer
      // must not turn a successful approval into a retryable delivery failure.
      // Core emits authoritative resolutions itself, including owner identity.
      if (env.source !== "external-runtime") return;
      try {
        const mirrored = window.codeshell.mobileRemote?.notifyApprovalResolved?.({
          requestId: env.requestId,
          sessionId: env.sessionId,
          approved: decision === "approve",
        });
        void Promise.resolve(mirrored).catch((error) => {
          try {
            window.codeshell.log?.("approval.mirror.failed", { error: String(error) });
          } catch {
            // Diagnostics must not change an already accepted decision.
          }
        });
      } catch (error) {
        try {
          window.codeshell.log?.("approval.mirror.failed", { error: String(error) });
        } catch {
          // Diagnostics must not change an already accepted decision.
        }
      }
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
          message: t("activityApprovals.failed"),
          detail: error instanceof Error ? error.message : String(error),
          variant: "error",
        });
      },
    );
    return submission;
  };

  const approvalForBucket = (bucket: string): ApprovalRequestEnvelope | null =>
    approvalQueue.find(
      (env) =>
        !retiredApprovalKeysRef.current.has(approvalKey(env)) &&
        approvalBucketsRef.current.get(approvalKey(env)) === bucket,
    ) ?? null;
  // Settings reads can finish out of order across Sessions. A different
  // Session's earlier queue entry must not hide this conversation's approval.
  const visibleApproval = approvalForBucket(activeBucket);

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
    approvalForBucket,
    setViewMode,
  };
}
