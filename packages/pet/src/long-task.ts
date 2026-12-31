/**
 * Durable Pet long-task domain model.
 *
 * The package owns the state machine and the bounded context contract. Hosts
 * own persistence, worker control, and UI transport. Keeping those effects out
 * of this module lets Desktop and a future headless host share identical task
 * semantics without teaching core about Pet.
 */

import { normalizeReplyAttachmentPaths, normalizeReplyButton } from "./long-task-reply.js";
import { isTerminalTaskStatus } from "./long-task-context.js";
export {
  buildPetLongTaskContext,
  petLongTaskResumePrompt,
  type PetLongTaskContext,
} from "./long-task-context.js";
import {
  isPetEstimateMinutes,
  validPetExecutionBinding,
  type PetExecutionBinding,
  type PetExecutionTarget,
  type PetWorkExecutionBackend,
} from "./delegation.js";
import { executionFields, parseTaskContinuation } from "./long-task-execution.js";

export const PET_LONG_TASK_SCHEMA_VERSION = 1 as const;
export const MAX_PET_LONG_TASK_EVENTS = 120;
export const MAX_PET_LONG_TASK_SUMMARY_LENGTH = 8_000;

export const PET_LONG_TASK_STATUSES = [
  "queued",
  "running",
  "waiting",
  "paused",
  "interrupted",
  "completed",
  "failed",
  "cancelled",
] as const;
export type PetLongTaskStatus = (typeof PET_LONG_TASK_STATUSES)[number];

export type PetLongTaskPhase =
  | "planning"
  | "executing"
  | "waiting-user"
  | "waiting-worker"
  | "finalizing";

export type PetLongTaskVerificationMode = "turn" | "goal";

export interface PetLongTaskArtifact {
  kind: "session" | "result" | "file" | "url";
  label: string;
  /** Opaque host reference. The Pet package never dereferences it. */
  reference: string;
}

/** Host-owned delivery route for a proactive completion receipt. */
export interface PetLongTaskCompletionTarget {
  accountId?: string;
  threadId?: string;
  kind: "im-gateway";
  channel: string;
  target: string;
  /** Authenticated origin; required for replying to permission prompts over IM. */
  senderId?: string;
  isDirectMessage?: boolean;
  /** How this route renders a GatewayReply URL action. */
  replyButton?: "native" | "link";
  /** Host-mediated attachment kinds supported by the originating route. */
  replyAttachmentKinds?: PetReplyAttachmentKind[];
}

export type PetReplyAttachmentKind = "image" | "file" | "audio" | "video";

export type PetLongTaskEventKind =
  | "created"
  | "started"
  | "run-bound"
  | "run-prepared"
  | "result-updated"
  | "progress"
  | "waiting"
  | "paused"
  | "resumed"
  | "retrying"
  | "artifact"
  | "checkpoint"
  | "verification-changed"
  | "completion-target-set"
  | "interrupted"
  | "completed"
  | "failed"
  | "cancelled"
  | "closure-decided"
  | "continuation-started"
  | "closure-recorded"
  | "work-memory-recorded";

export interface PetLongTaskEvent {
  id: string;
  sequence: number;
  /** Older coordinators persisted a background yield as an interruption. */
  completionKind?: "background_wait";
  kind: PetLongTaskEventKind;
  at: number;
  message?: string;
  phase?: PetLongTaskPhase;
  waitingFor?: string;
  nextAction?: string;
  artifacts?: PetLongTaskArtifact[];
  attempt?: number;
  runId?: string;
  clientMessageId?: string;
}

export interface PetLongTask {
  estimatedMinutes?: number;
  schemaVersion: typeof PET_LONG_TASK_SCHEMA_VERSION;
  queuedInputVersion?: number;
  submissionPending?: true;
  /** Durable receipt for a lost background wait, separate from a terminal closure. */
  waitInterruption?: "pending" | "reported";
  /** Verified first submission, independent of later attempts on this Session. */
  launchTurnId?: string;
  id: string;
  originClientMessageId: string;
  /** Canonical Host request digest for idempotent delegation launches. Older rows omit it. */
  launchDigest?: string;
  /** Common user turn when one request creates separate launch identities. */
  requestClientMessageId?: string;
  objective: string;
  workspacePath: string | null;
  sessionId: string;
  /** Explicit external execution backend, when the user required one. */
  executionBackend?: PetWorkExecutionBackend;
  executionTarget?: PetExecutionTarget;
  executionBinding?: PetExecutionBinding;
  /** Ordinary final response, or persistent Goal verdict, required for closure. */
  verificationMode: PetLongTaskVerificationMode;
  /** Goal observed on this task's run or supplied by its continuation. Legacy rows may lack it. */
  goalId?: string;
  completionTarget?: PetLongTaskCompletionTarget;
  /** Number of terminal-result decisions Mimi has autonomously continued. */
  continuationDepth?: number;
  status: PetLongTaskStatus;
  phase: PetLongTaskPhase;
  attempt: number;
  /** Current run's transcript user-message id; absent in historical rows. */
  runId?: string;
  /** A background wake keeps its launch id for withdrawal but emits events without it. */
  backgroundRunId?: string;
  /** Expected launch client id before binding, original input id across background wakes. */
  clientMessageId?: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
  /** User-visible closure effects finished and are safe to deduplicate on replay. */
  closureRecordedAt?: number;
  /** The current attempt's terminal outcome reached durable Pet work memory. */
  workMemoryRecordedAt?: number;
  /** Durable Mimi closure decision, persisted before any continuation side effect. */
  closureDecision?: PetLongTaskClosureDecision;
  /** A foreground chat reserved this terminal result but has not committed a reply. */
  closureClaim?: PetClosureClaim;
  /** Latest assistant-authored result/checkpoint, kept separate from UI progress text. */
  resultSummary?: string;
  summary?: string;
  /** A provider observation, independent of an actionable Host decision. */
  runtimeWait?: "approval" | "input";
  waitingFor?: string;
  nextAction?: string;
  lastError?: string;
  artifacts: PetLongTaskArtifact[];
  events: PetLongTaskEvent[];
}

export interface PetLongTaskContinuationDecision {
  clientMessageId: string;
  objective: string;
  workspacePath: string | null;
  /** Host-bound original Session; historical decisions may omit it. */
  targetSessionId?: string;
  executionBackend?: PetWorkExecutionBackend;
  executionTarget?: PetExecutionTarget;
  executionBinding?: PetExecutionBinding;
}

export interface PetClosureClaim {
  key: string;
  userMessageId: string;
  managerSessionId: string;
  holder: string;
}

export interface PetLongTaskClosureDecision {
  /** The notice router owns the reply to this inbound message once committed. */
  replyTo?: Pick<PetClosureClaim, "userMessageId" | "managerSessionId">;
  key: string;
  text: string;
  decidedAt: number;
  /** Explicit GatewayReply attachment intent from Mimi's closure turn. */
  replyAttachmentPaths?: string[];
  /** Optional GatewayReply URL action, persisted for idempotent replay. */
  replyButton?: { text: string; url: string };
  continuation?: PetLongTaskContinuationDecision;
  launch?: { sessionId: string; taskId?: string; at: number };
}

export interface PetLongTaskSnapshot {
  revision: number;
  observedAt: number;
  tasks: PetLongTask[];
}

export type PetLongTaskControlAction = "pause" | "resume" | "retry" | "cancel";

export interface PetLongTaskControlRequest {
  taskId: string;
  action: PetLongTaskControlAction;
}

export type PetLongTaskControlResult =
  | { ok: true; task: PetLongTask }
  | { ok: false; code: "not-found" | "invalid-state" | "worker-error"; message: string };

export interface CreatePetLongTaskInput {
  estimatedMinutes?: number;
  id: string;
  originClientMessageId: string;
  /** Canonical Host request digest for idempotent delegation launches. Older rows omit it. */
  launchDigest?: string;
  /** Common user turn when one request creates separate launch identities. */
  requestClientMessageId?: string;
  objective: string;
  workspacePath: string | null;
  sessionId: string;
  runId?: string;
  clientMessageId?: string;
  executionBackend?: PetWorkExecutionBackend;
  executionTarget?: PetExecutionTarget;
  executionBinding?: PetExecutionBinding;
  verificationMode?: PetLongTaskVerificationMode;
  goalId?: string;
  completionTarget?: PetLongTaskCompletionTarget;
  continuationDepth?: number;
  at: number;
}

export type PetLongTaskTransition = {
  /** Optimistic fence for observations queued before retry/resume. */
  attempt?: number;
  runId?: string;
  clientMessageId?: string;
} & PetLongTaskTransitionInput;

type PetLongTaskTransitionInput =
  | { kind: "queued-input-revised"; at: number; version: number; objective: string }
  | { kind: "execution-bound"; at: number; binding: PetExecutionBinding }
  | { kind: "goal-bound"; at: number; goalId: string }
  | { kind: "run-prepared"; at: number; clientMessageId?: string }
  | { kind: "run-bound"; at: number; runId: string; previousRunId?: string; launchTurnId?: string }
  | {
      kind: "result-updated";
      at: number;
      attempt: number;
      runId: string;
      summary?: string;
      terminalStatus?: "completed" | "failed";
    }
  | {
      kind: "started";
      at: number;
      message?: string;
      sessionStartedAt?: number;
      launchTurnId?: string;
    }
  | { kind: "progress"; at: number; phase: PetLongTaskPhase; summary: string }
  | {
      kind: "waiting";
      at: number;
      waitingFor: string;
      message?: string;
      runtimeWait?: "approval" | "input";
    }
  | { kind: "waiting-worker"; at: number; waitingFor: string; message?: string }
  | { kind: "paused"; at: number; reason?: string }
  | { kind: "resumed"; at: number; message?: string }
  | { kind: "retrying"; at: number; reason?: string }
  | { kind: "artifact"; at: number; artifacts: PetLongTaskArtifact[] }
  | {
      kind: "checkpoint";
      at: number;
      summary: string;
      nextAction?: string;
      artifacts?: PetLongTaskArtifact[];
    }
  | { kind: "verification-changed"; at: number; mode: PetLongTaskVerificationMode }
  | { kind: "completion-target-set"; at: number; completionTarget: PetLongTaskCompletionTarget }
  | {
      /** Repairs rows written by hosts that closed a foreground background_wait yield. */
      kind: "background-wait-recovered";
      at: number;
      attemptStartedAt: number;
      reason: string;
    }
  | {
      kind: "closure-claimed" | "closure-released";
      at: number;
      claim: PetClosureClaim;
      expectedRevision?: number;
    }
  | { kind: "interrupted"; at: number; reason: string; refused?: true; missingBackground?: true }
  | { kind: "interruption-reported"; at: number; expectedRevision: number }
  | {
      kind: "completed";
      at: number;
      summary?: string;
      artifacts?: PetLongTaskArtifact[];
    }
  | { kind: "failed"; at: number; error: string; summary?: string; refusedBeforeAdmission?: true }
  | { kind: "cancelled"; at: number; reason?: string }
  | {
      kind: "closure-decided";
      expectedRevision?: number;
      claim?: PetClosureClaim;
      at: number;
      key: string;
      text: string;
      replyAttachmentPaths?: string[];
      replyButton?: { text: string; url: string };
      continuation?: PetLongTaskContinuationDecision;
    }
  | {
      kind: "continuation-started";
      at: number;
      key: string;
      sessionId: string;
      taskId?: string;
    }
  | {
      kind: "closure-recorded" | "work-memory-recorded";
      at: number;
      /** Optional optimistic fence for async closure side effects. */
      attempt?: number;
      status?: PetLongTaskStatus;
    };

/** Stable identity shared by settlement, continuation and notice delivery for one attempt. */
export function petLongTaskClosureKey(task: Pick<PetLongTask, "id" | "attempt" | "status">): string {
  return `${task.id}:${task.attempt}:${task.status}`;
}

function bounded(value: string | undefined, maximum: number): string | undefined {
  const normalized = value?.replace(/\s+/gu, " ").trim();
  if (!normalized) return undefined;
  return normalized.length > maximum ? `${normalized.slice(0, maximum - 1)}…` : normalized;
}

function validRouteScope(value: unknown, limit: number): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= limit && !/[\u0000-\u001f\u007f]/u.test(value);
}

/**
 * Canonical IM completion route, or undefined when it is not addressable.
 * Shared with host stores that persist the same route shape so field limits
 * stay defined in one place.
 */
export function normalizePetLongTaskCompletionTarget(
  value: unknown,
): PetLongTaskCompletionTarget | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const channel = typeof record.channel === "string" ? record.channel.trim().toLowerCase() : "";
  const target = typeof record.target === "string" ? record.target.trim() : "";
  if (
    (record.accountId !== undefined && !validRouteScope(record.accountId, 128)) ||
    (record.threadId !== undefined && !validRouteScope(record.threadId, 256)) ||
    record.kind !== "im-gateway" ||
    !/^[a-z0-9_-]{1,32}$/u.test(channel) ||
    !target ||
    target.length > 4_096 ||
    /[\u0000-\u001f\u007f]/u.test(target)
  ) {
    return undefined;
  }
  const replyAttachmentKinds =
    Array.isArray(record.replyAttachmentKinds) &&
    record.replyAttachmentKinds.length <= 4 &&
    record.replyAttachmentKinds.every((kind) =>
      ["image", "file", "audio", "video"].includes(String(kind)),
    )
      ? ([...new Set(record.replyAttachmentKinds)] as PetReplyAttachmentKind[])
      : [];
  const replyButton =
    record.replyButton === "native" || record.replyButton === "link"
      ? record.replyButton
      : undefined;
  return {
    kind: "im-gateway",
    channel,
    target,
    ...(record.accountId && { accountId: record.accountId }),
    ...(record.threadId && { threadId: record.threadId }),
    ...(typeof record.senderId === "string" &&
    record.senderId.trim() &&
    record.senderId.length <= 4_096 &&
    !/[\u0000-\u001f\u007f]/u.test(record.senderId)
      ? { senderId: record.senderId.trim(), isDirectMessage: record.isDirectMessage === true }
      : {}),
    ...(replyButton ? { replyButton } : {}),
    ...(replyAttachmentKinds.length > 0 ? { replyAttachmentKinds } : {}),
  };
}

function normalizeArtifacts(
  value: readonly PetLongTaskArtifact[] | undefined,
): PetLongTaskArtifact[] {
  if (!value) return [];
  const seen = new Set<string>();
  const artifacts: PetLongTaskArtifact[] = [];
  for (const artifact of value) {
    if (!artifact || !["session", "result", "file", "url"].includes(artifact.kind)) continue;
    const label = bounded(artifact.label, 160);
    const reference = bounded(artifact.reference, 2_048);
    if (!label || !reference) continue;
    const key = `${artifact.kind}\u0000${reference}`;
    if (seen.has(key)) continue;
    seen.add(key);
    artifacts.push({ kind: artifact.kind, label, reference });
    if (artifacts.length >= 24) break;
  }
  return artifacts;
}

function mergeArtifacts(
  current: readonly PetLongTaskArtifact[],
  incoming: readonly PetLongTaskArtifact[] | undefined,
): PetLongTaskArtifact[] {
  return normalizeArtifacts([...current, ...(incoming ?? [])]);
}

function appendEvent(
  task: PetLongTask,
  input: Omit<PetLongTaskEvent, "id" | "sequence">,
): PetLongTaskEvent[] {
  const sequence = (task.events.at(-1)?.sequence ?? 0) + 1;
  const event: PetLongTaskEvent = {
    ...input,
    id: `${task.id}:${sequence}`,
    sequence,
    message: bounded(input.message, 2_000),
    waitingFor: bounded(input.waitingFor, 500),
    nextAction: bounded(input.nextAction, 500),
    artifacts: input.artifacts ? normalizeArtifacts(input.artifacts) : undefined,
  };
  return [...task.events, event].slice(-MAX_PET_LONG_TASK_EVENTS);
}

export function createPetLongTask(input: CreatePetLongTaskInput): PetLongTask {
  const execution = executionFields(input);
  if (!execution) throw Error("Invalid delegated execution identity");
  const id = bounded(input.id, 128);
  const originClientMessageId = bounded(input.originClientMessageId, 256);
  const objective = bounded(input.objective, 8_000);
  const sessionId = bounded(input.sessionId, 256);
  if (!id || !originClientMessageId || !objective || !sessionId) {
    throw new Error("invalid Pet long-task identity or objective");
  }
  const workspacePath = input.workspacePath ? bounded(input.workspacePath, 4_096) : null;
  const completionTarget = normalizePetLongTaskCompletionTarget(input.completionTarget);
  const continuationDepth =
    typeof input.continuationDepth === "number" &&
    Number.isSafeInteger(input.continuationDepth) &&
    input.continuationDepth > 0
      ? input.continuationDepth
      : 0;
  const created: PetLongTaskEvent = {
    id: `${id}:1`,
    sequence: 1,
    kind: "created",
    at: input.at,
    message: "Long-running work accepted and queued",
    phase: "planning",
    nextAction: "Start the work session",
  };
  return {
    schemaVersion: PET_LONG_TASK_SCHEMA_VERSION,
    id,
    originClientMessageId,
    ...(input.launchDigest ? { launchDigest: input.launchDigest } : {}),
    ...(input.requestClientMessageId
      ? { requestClientMessageId: bounded(input.requestClientMessageId, 256) }
      : {}),
    objective,
    workspacePath: workspacePath ?? null,
    sessionId,
    ...(isPetEstimateMinutes(input.estimatedMinutes)
      ? { estimatedMinutes: input.estimatedMinutes }
      : {}),
    ...execution,
    verificationMode: input.verificationMode === "goal" ? "goal" : "turn",
    ...(input.verificationMode === "goal" && input.goalId && { goalId: input.goalId }),
    ...(completionTarget ? { completionTarget } : {}),
    ...(continuationDepth > 0 ? { continuationDepth } : {}),
    status: "queued",
    phase: "planning",
    attempt: 1,
    runId: input.runId,
    clientMessageId: input.clientMessageId,
    revision: 1,
    createdAt: input.at,
    updatedAt: input.at,
    nextAction: "Start the work session",
    artifacts: [{ kind: "session", label: "Work session", reference: sessionId }],
    events: [created],
  };
}

/**
 * Apply one durable transition. Terminal tasks only accept retry/cancel or a
 * closure-delivery acknowledgement. A completed task can also record an explicit
 * result update fenced to its current run and attempt. Late worker events cannot
 * undo an explicit user action such as pause, cancel, or retry.
 */
export function transitionPetLongTask(
  current: PetLongTask,
  transition: PetLongTaskTransition,
): PetLongTask {
  if (transition.attempt !== undefined && transition.attempt !== current.attempt) return current;
  if (
    transition.kind === "cancelled" &&
    transition.clientMessageId !== undefined &&
    (current.status === "completed" || current.status === "failed")
  )
    return current;
  if (
    current.status === "paused" &&
    transition.runId !== undefined &&
    transition.kind !== "cancelled"
  )
    return current;
  if (
    transition.kind !== "run-bound" &&
    transition.kind !== "run-prepared" &&
    transition.kind !== "retrying" &&
    ((transition.runId !== undefined &&
      (transition.runId !== current.runId ||
        transition.clientMessageId !== current.clientMessageId)) ||
      (transition.clientMessageId !== undefined &&
        transition.clientMessageId !== current.clientMessageId))
  )
    return current;
  if (transition.kind === "interruption-reported") {
    if (
      current.status !== "interrupted" ||
      current.waitInterruption !== "pending" ||
      current.revision !== transition.expectedRevision
    )
      return current;
    return { ...current, revision: current.revision + 1, waitInterruption: "reported" };
  }
  if (transition.kind === "closure-claimed" || transition.kind === "closure-released") {
    const { claim } = transition;
    if (
      (transition.expectedRevision !== undefined &&
        transition.expectedRevision !== current.revision) ||
      !validClosureClaim(claim) ||
      claim.key !== petLongTaskClosureKey(current) ||
      current.status === "cancelled" ||
      !isTerminalTaskStatus(current.status) ||
      current.closureRecordedAt !== undefined ||
      current.closureDecision?.key === claim.key
    )
      return current;
    if (
      transition.kind === "closure-claimed"
        ? current.closureClaim !== undefined
        : !sameClosureClaim(current.closureClaim, claim)
    ) {
      return current;
    }
    // This is an admission lease. It must not add a user-visible progress
    // event or change the terminal time used to order completed tasks.
    return {
      ...current,
      revision: current.revision + 1,
      closureClaim: transition.kind === "closure-claimed" ? { ...claim } : undefined,
    };
  }
  if (
    transition.kind === "closure-decided" &&
    (!sameClosureClaim(current.closureClaim, transition.claim) ||
      (transition.expectedRevision !== undefined &&
        transition.expectedRevision !== current.revision))
  ) return current;
  if (transition.kind === "result-updated" && (current.status !== "completed" || !current.runId))
    return current;
  if (
    (transition.kind === "closure-decided" || transition.kind === "continuation-started") &&
    (!isTerminalTaskStatus(current.status) || transition.key !== petLongTaskClosureKey(current))
  )
    return current;
  if (transition.kind === "closure-decided" && current.closureDecision?.key === transition.key) {
    return current;
  }
  if (
    transition.kind === "continuation-started" &&
    current.closureDecision?.key === transition.key &&
    current.closureDecision.launch
  ) {
    return current;
  }
  // Stream and projection observations are handled on separate async paths.
  // An older projection can therefore arrive after a newer assistant checkpoint;
  // never let that stale progress erase the final result we will notify with.
  if (
    transition.at < current.updatedAt &&
    (transition.kind === "started" ||
      transition.kind === "progress" ||
      transition.kind === "waiting" ||
      transition.kind === "waiting-worker" ||
      transition.kind === "resumed" ||
      transition.kind === "checkpoint" ||
      transition.kind === "interrupted" ||
      transition.kind === "completed" ||
      transition.kind === "failed" ||
      transition.kind === "cancelled")
  ) {
    return current;
  }
  if (
    isTerminalTaskStatus(current.status) &&
    transition.kind !== "retrying" &&
    transition.kind !== "cancelled" &&
    transition.kind !== "background-wait-recovered" &&
    transition.kind !== "result-updated" &&
    transition.kind !== "closure-decided" &&
    transition.kind !== "continuation-started" &&
    transition.kind !== "closure-recorded" &&
    transition.kind !== "work-memory-recorded"
  ) {
    return current;
  }
  if (
    current.status === "cancelled" &&
    transition.kind !== "retrying" &&
    transition.kind !== "closure-decided" &&
    transition.kind !== "continuation-started" &&
    transition.kind !== "closure-recorded" &&
    transition.kind !== "work-memory-recorded"
  ) {
    return current;
  }
  if (
    (transition.kind === "closure-recorded" || transition.kind === "work-memory-recorded") &&
    (!isTerminalTaskStatus(current.status) ||
      (transition.attempt !== undefined && transition.attempt !== current.attempt) ||
      (transition.status !== undefined && transition.status !== current.status) ||
      (transition.kind === "work-memory-recorded" && current.closureRecordedAt === undefined))
  ) {
    return current;
  }

  const next: PetLongTask = {
    ...current,
    revision: current.revision + 1,
    updatedAt: Math.max(current.updatedAt, transition.at),
    events: current.events,
  };
  let event: Omit<PetLongTaskEvent, "id" | "sequence">;
  if (transition.kind === "run-prepared" || transition.kind === "retrying")
    next.submissionPending = true;
  if (
    transition.kind === "run-bound" ||
    transition.kind === "started" ||
    transition.kind === "failed"
  )
    delete next.submissionPending;
  if (
    (transition.kind === "started" || transition.kind === "run-bound") &&
    transition.launchTurnId &&
    current.attempt === 1 &&
    current.executionBinding &&
    !current.launchTurnId &&
    transition.launchTurnId === (transition.kind === "started" ? current.runId : transition.runId)
  )
    next.launchTurnId = transition.launchTurnId;
  switch (transition.kind) {
    case "goal-bound":
      if (current.verificationMode !== "goal" || current.goalId === transition.goalId) return current;
      next.goalId = transition.goalId;
      return next;
    case "execution-bound":
      if (
        !current.executionTarget ||
        current.executionBinding ||
        current.status !== "queued" ||
        !validPetExecutionBinding(current.executionTarget, transition.binding)
      )
        throw Error("Invalid or stale delegation target");
      next.executionBinding = transition.binding;
      return next;
    case "queued-input-revised":
      if (
        !Number.isSafeInteger(transition.version) ||
        transition.version <= (current.queuedInputVersion ?? 0) ||
        !transition.objective.trim() ||
        transition.objective.length > 8000
      )
        return current;
      next.objective = transition.objective;
      next.queuedInputVersion = transition.version;
      event = {
        kind: "progress",
        at: transition.at,
        message: "Queued task input revised before execution",
      };
      break;
    case "run-prepared":
      Object.assign(next, { runId: undefined, clientMessageId: transition.clientMessageId });
      event = { kind: transition.kind, at: transition.at, message: "Preparing to continue work" };
      break;
    case "run-bound":
      if (current.runId !== transition.previousRunId) return current;
      // A resume can prepare a different launch before a queued start is applied.
      // Unbound launches share undefined previousRunId; the submit id is their CAS.
      if (
        !current.runId &&
        current.clientMessageId !== undefined &&
        current.clientMessageId !== transition.clientMessageId
      )
        return current;
      if (current.runId === transition.runId) return current;
      Object.assign(next, {
        runId: transition.runId,
        clientMessageId: transition.clientMessageId ?? current.clientMessageId,
        backgroundRunId:
          current.runId && !transition.clientMessageId ? transition.runId : undefined,
        status: "running",
        phase: "executing",
        resultSummary: undefined,
        waitingFor: undefined,
      });
      event = { kind: transition.kind, at: transition.at, message: "Work session started" };
      break;
    case "result-updated": {
      const summary = bounded(transition.summary, MAX_PET_LONG_TASK_SUMMARY_LENGTH);
      const message = summary ?? current.resultSummary ?? "Work session result confirmed";
      if (
        current.events.some(
          (item) =>
            item.kind === "result-updated" &&
            item.runId === transition.runId &&
            item.attempt === current.attempt,
        ) &&
        (!summary || summary === current.resultSummary) &&
        (!transition.terminalStatus || transition.terminalStatus === current.status)
      )
        return current;
      Object.assign(next, {
        status: transition.terminalStatus ?? current.status,
        ...(transition.terminalStatus &&
          transition.terminalStatus !== current.status && {
            closureClaim: undefined,
            closureDecision: undefined,
            closureRecordedAt: undefined,
          }),
        ...(summary ? { resultSummary: summary, summary } : {}),
        ...(transition.terminalStatus === "failed"
          ? { lastError: summary, completedAt: transition.at }
          : {}),
      });
      event = { kind: transition.kind, at: transition.at, phase: "finalizing", message };
      break;
    }
    case "started":
      if (
        transition.sessionStartedAt &&
        current.executionBinding &&
        !current.executionBinding.sessionStartedAt
      )
        next.executionBinding = {
          ...current.executionBinding,
          sessionStartedAt: transition.sessionStartedAt,
        };
      Object.assign(next, {
        status: "running",
        phase: "executing",
        startedAt: current.startedAt ?? transition.at,
        waitingFor: undefined,
        nextAction: "Continue until the objective is verified complete",
        lastError: undefined,
      });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: "executing",
        message: transition.message ?? "Work session started",
        nextAction: next.nextAction,
      };
      break;
    case "progress":
      Object.assign(next, {
        status: "running",
        phase: transition.phase,
        summary: bounded(transition.summary, MAX_PET_LONG_TASK_SUMMARY_LENGTH),
        waitingFor: undefined,
        nextAction: "Continue until the objective is verified complete",
      });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: transition.phase,
        message: next.summary,
        nextAction: next.nextAction,
      };
      break;
    case "waiting":
      Object.assign(next, {
        status: "waiting",
        phase: "waiting-user",
        waitingFor: bounded(transition.waitingFor, 500),
        runtimeWait: transition.runtimeWait,
        nextAction: "Open the work session and resolve the pending decision",
      });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: "waiting-user",
        message: transition.message,
        waitingFor: next.waitingFor,
        nextAction: next.nextAction,
      };
      break;
    case "waiting-worker":
      Object.assign(next, {
        status: "waiting",
        phase: "waiting-worker",
        waitingFor: bounded(transition.waitingFor, 500),
        nextAction: "Wait for the background result notification",
      });
      event = {
        // The public event vocabulary intentionally keeps one waiting kind;
        // phase distinguishes a worker wait from a user decision.
        kind: "waiting",
        at: transition.at,
        phase: "waiting-worker",
        message: transition.message ?? next.waitingFor,
        waitingFor: next.waitingFor,
        nextAction: next.nextAction,
      };
      break;
    case "paused":
      Object.assign(next, {
        status: "paused",
        phase: "waiting-worker",
        waitingFor: bounded(transition.reason, 500) ?? "Paused by user",
        nextAction: "Resume when ready",
      });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: "waiting-worker",
        message: next.waitingFor,
        nextAction: next.nextAction,
      };
      break;
    case "resumed":
      Object.assign(next, {
        status: "running",
        phase: "executing",
        waitingFor: undefined,
        nextAction: "Continue from the latest durable checkpoint",
        lastError: undefined,
      });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: "executing",
        message: transition.message ?? "Long-running work resumed",
        nextAction: next.nextAction,
      };
      break;
    case "retrying":
      Object.assign(next, {
        status: "queued",
        phase: "planning",
        attempt: current.attempt + 1,
        runId: undefined,
        clientMessageId: transition.clientMessageId,
        // A retry is a new attempt in the same durable Session. Keeping the
        // previous attempt's start time would let an old projection terminal
        // pass the new attempt's time fence.
        startedAt: undefined,
        completedAt: undefined,
        closureRecordedAt: undefined,
        workMemoryRecordedAt: undefined,
        closureDecision: undefined,
        closureClaim: undefined,
        waitingFor: undefined,
        nextAction: "Retry from the existing work session and checkpoint",
        lastError: undefined,
      });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: "planning",
        message: transition.reason ?? `Retry attempt ${next.attempt}`,
        nextAction: next.nextAction,
      };
      break;
    case "artifact":
      Object.assign(next, {
        artifacts: mergeArtifacts(current.artifacts, transition.artifacts),
      });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: next.phase,
        message: "Work session produced an artifact",
        artifacts: transition.artifacts,
      };
      break;
    case "checkpoint":
      Object.assign(next, {
        summary: bounded(transition.summary, MAX_PET_LONG_TASK_SUMMARY_LENGTH),
        resultSummary: bounded(transition.summary, MAX_PET_LONG_TASK_SUMMARY_LENGTH),
        nextAction: bounded(transition.nextAction, 500) ?? current.nextAction,
        artifacts: mergeArtifacts(current.artifacts, transition.artifacts),
      });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: next.phase,
        message: next.summary,
        nextAction: next.nextAction,
        artifacts: transition.artifacts,
      };
      break;
    case "verification-changed":
      Object.assign(next, { verificationMode: transition.mode });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: next.phase,
        message:
          transition.mode === "goal"
            ? "Completion now requires a verified Goal verdict"
            : "Completion now follows the ordinary Work Session result",
      };
      break;
    case "completion-target-set": {
      const completionTarget = normalizePetLongTaskCompletionTarget(transition.completionTarget);
      if (!completionTarget) return current;
      Object.assign(next, { completionTarget });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: next.phase,
        message: "Completion notification route registered",
      };
      break;
    }
    case "background-wait-recovered":
      Object.assign(next, {
        status: "interrupted",
        phase: "waiting-worker",
        // Fence the generic terminal that caused the bad closure while still
        // accepting a later background-notification run from the same Session.
        startedAt: Math.max(current.createdAt, transition.attemptStartedAt),
        completedAt: undefined,
        closureRecordedAt: undefined,
        workMemoryRecordedAt: undefined,
        closureDecision: undefined,
        closureClaim: undefined,
        waitingFor: bounded(transition.reason, 500),
        nextAction: "Resume from the durable work session",
        lastError: undefined,
        artifacts: current.artifacts.filter((artifact) => artifact.kind !== "result"),
      });
      event = {
        kind: "interrupted",
        at: transition.at,
        phase: "waiting-worker",
        message: next.waitingFor,
        nextAction: next.nextAction,
      };
      break;
    case "interrupted":
      if (transition.refused) delete next.submissionPending;
      if (transition.missingBackground) next.waitInterruption = "pending";
      else delete next.waitInterruption;
      Object.assign(next, {
        status: "interrupted",
        phase: "waiting-worker",
        waitingFor: bounded(transition.reason, 500),
        nextAction: "Resume from the durable work session",
      });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: "waiting-worker",
        message: next.waitingFor,
        nextAction: next.nextAction,
      };
      break;
    case "completed": {
      const resultSummary =
        bounded(transition.summary, MAX_PET_LONG_TASK_SUMMARY_LENGTH) ?? current.resultSummary;
      Object.assign(next, {
        status: "completed",
        phase: "finalizing",
        completedAt: transition.at,
        ...(resultSummary ? { resultSummary } : {}),
        summary: resultSummary ?? current.summary ?? "Objective completed",
        waitingFor: undefined,
        nextAction: undefined,
        lastError: undefined,
        artifacts: mergeArtifacts(current.artifacts, transition.artifacts),
      });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: "finalizing",
        message: next.summary,
        artifacts: transition.artifacts,
      };
      break;
    }
    case "failed":
      Object.assign(next, {
        status: "failed",
        phase: "finalizing",
        completedAt: transition.at,
        ...(transition.refusedBeforeAdmission &&
          !current.startedAt &&
          !current.runId && { closureRecordedAt: transition.at }),
        summary: bounded(transition.summary, MAX_PET_LONG_TASK_SUMMARY_LENGTH) ?? current.summary,
        waitingFor: undefined,
        nextAction: "Inspect the failure, then retry or cancel",
        lastError: bounded(transition.error, 2_000),
      });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: "finalizing",
        message: next.lastError,
        nextAction: next.nextAction,
      };
      break;
    case "cancelled":
      Object.assign(next, {
        status: "cancelled",
        closureClaim: undefined,
        phase: "finalizing",
        completedAt: transition.at,
        waitingFor: undefined,
        nextAction: undefined,
      });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: "finalizing",
        message: transition.reason ?? "Cancelled by user",
      };
      break;
    case "closure-decided": {
      const key = bounded(transition.key, 512);
      const text = transition.text.trim().slice(0, MAX_PET_LONG_TASK_SUMMARY_LENGTH);
      if (!key || !text) return current;
      const replyAttachmentPaths = normalizeReplyAttachmentPaths(transition.replyAttachmentPaths);
      if (transition.replyAttachmentPaths !== undefined && !replyAttachmentPaths) return current;
      const replyButton = normalizeReplyButton(transition.replyButton);
      if (transition.replyButton !== undefined && !replyButton) return current;
      const continuation = transition.continuation;
      const execution = continuation && executionFields(continuation);
      if (execution === null) throw Error("Invalid continuation target");
      const normalizedContinuation = continuation
        ? {
            clientMessageId: continuation.clientMessageId.slice(0, 256),
            objective: continuation.objective.trim().slice(0, 8_000),
            workspacePath:
              typeof continuation.workspacePath === "string"
                ? continuation.workspacePath.slice(0, 4_096)
                : null,
            ...(continuation.targetSessionId
              ? { targetSessionId: continuation.targetSessionId }
              : {}),
            ...execution,
          }
        : undefined;
      if (
        normalizedContinuation &&
        (!normalizedContinuation.clientMessageId || !normalizedContinuation.objective)
      ) {
        return current;
      }
      Object.assign(next, {
        closureClaim: undefined,
        closureDecision: {
          ...(transition.claim && {
            replyTo: {
              userMessageId: transition.claim.userMessageId,
              managerSessionId: transition.claim.managerSessionId,
            },
          }),
          key,
          text,
          decidedAt: transition.at,
          ...(replyAttachmentPaths ? { replyAttachmentPaths } : {}),
          ...(replyButton ? { replyButton } : {}),
          ...(normalizedContinuation ? { continuation: normalizedContinuation } : {}),
        },
      });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: current.phase,
        message: normalizedContinuation
          ? "Mimi recorded a durable continuation decision"
          : "Mimi recorded a durable closure reply",
      };
      break;
    }
    case "continuation-started": {
      if (
        current.closureDecision?.key !== transition.key ||
        !current.closureDecision.continuation
      ) {
        return current;
      }
      const sessionId = transition.sessionId.trim().slice(0, 256);
      if (!sessionId) return current;
      Object.assign(next, {
        closureDecision: {
          ...current.closureDecision,
          launch: {
            sessionId,
            ...(transition.taskId ? { taskId: transition.taskId.slice(0, 128) } : {}),
            at: transition.at,
          },
        },
      });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: current.phase,
        message: "The durable continuation task was started",
      };
      break;
    }
    case "closure-recorded":
      Object.assign(next, { closureRecordedAt: transition.at });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: current.phase,
        message: "Terminal closure delivered",
      };
      break;
    case "work-memory-recorded":
      Object.assign(next, { workMemoryRecordedAt: transition.at });
      event = {
        kind: transition.kind,
        at: transition.at,
        phase: current.phase,
        message: "Terminal outcome recorded in Pet work memory",
      };
      break;
  }
  if (next.backgroundRunId !== next.runId) delete next.backgroundRunId;
  if (next.status !== "interrupted") delete next.waitInterruption;
  next.events = appendEvent(current, {
    ...event,
    attempt: next.attempt,
    runId: next.runId,
    clientMessageId: next.clientMessageId,
  });
  if (next.status !== "waiting" || next.phase !== "waiting-user") delete next.runtimeWait;
  return next;
}

export function isPetLongTaskStatus(value: unknown): value is PetLongTaskStatus {
  return PET_LONG_TASK_STATUSES.some((status) => status === value);
}

function isPhase(value: unknown): value is PetLongTaskPhase {
  return (
    typeof value === "string" &&
    ["planning", "executing", "waiting-user", "waiting-worker", "finalizing"].includes(value)
  );
}

function isEventKind(value: unknown): value is PetLongTaskEventKind {
  return (
    typeof value === "string" &&
    [
      "created",
      "started",
      "run-bound",
      "run-prepared",
      "result-updated",
      "progress",
      "waiting",
      "paused",
      "resumed",
      "retrying",
      "artifact",
      "checkpoint",
      "verification-changed",
      "completion-target-set",
      "interrupted",
      "completed",
      "failed",
      "cancelled",
      "closure-decided",
      "continuation-started",
      "closure-recorded",
      "work-memory-recorded",
    ].includes(value)
  );
}

function parseEvent(value: unknown): PetLongTaskEvent | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const event = value as Record<string, unknown>;
  if (
    typeof event.id !== "string" ||
    !event.id ||
    typeof event.sequence !== "number" ||
    !Number.isSafeInteger(event.sequence) ||
    event.sequence < 1 ||
    !isEventKind(event.kind) ||
    typeof event.at !== "number" ||
    !Number.isFinite(event.at) ||
    (event.phase !== undefined && !isPhase(event.phase))
  ) {
    return null;
  }
  return {
    id: event.id.slice(0, 256),
    sequence: event.sequence,
    ...(event.kind === "interrupted" &&
    (event.completionKind === "background_wait" ||
      (event.completionKind === undefined &&
        event.message ===
          "The work session yielded until its background result notification arrives"))
      ? { completionKind: "background_wait" as const }
      : {}),
    kind: event.kind,
    at: event.at,
    ...(typeof event.attempt === "number" &&
    Number.isSafeInteger(event.attempt) &&
    event.attempt > 0
      ? { attempt: event.attempt }
      : {}),
    ...(typeof event.runId === "string" && event.runId.length > 0 && event.runId.length <= 256
      ? { runId: event.runId }
      : {}),
    ...(typeof event.clientMessageId === "string" &&
    event.clientMessageId.length > 0 &&
    event.clientMessageId.length <= 256
      ? { clientMessageId: event.clientMessageId }
      : {}),
    ...(typeof event.message === "string" ? { message: bounded(event.message, 2_000) } : {}),
    ...(isPhase(event.phase) ? { phase: event.phase } : {}),
    ...(typeof event.waitingFor === "string" ? { waitingFor: bounded(event.waitingFor, 500) } : {}),
    ...(typeof event.nextAction === "string" ? { nextAction: bounded(event.nextAction, 500) } : {}),
    ...(Array.isArray(event.artifacts)
      ? { artifacts: normalizeArtifacts(event.artifacts as PetLongTaskArtifact[]) }
      : {}),
  };
}

function validClosureClaim(value: unknown): value is PetClosureClaim {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const fields = value as Record<string, unknown>;
  return ["key", "holder", "userMessageId", "managerSessionId"].every((name) =>
    validRouteScope(fields[name], 512),
  );
}

function sameClosureClaim(a?: PetClosureClaim, b?: PetClosureClaim): boolean {
  if (!a || !b) return a === b;
  return (
    a.key === b.key &&
    a.holder === b.holder &&
    a.userMessageId === b.userMessageId &&
    a.managerSessionId === b.managerSessionId
  );
}

function parseClosureDecision(value: unknown): PetLongTaskClosureDecision | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.key !== "string" ||
    !record.key.trim() ||
    typeof record.text !== "string" ||
    !record.text.trim() ||
    typeof record.decidedAt !== "number" ||
    !Number.isFinite(record.decidedAt)
  ) {
    return undefined;
  }
  const replyAttachmentPaths = normalizeReplyAttachmentPaths(record.replyAttachmentPaths);
  if (record.replyAttachmentPaths !== undefined && !replyAttachmentPaths) return undefined;
  const replyButton = normalizeReplyButton(record.replyButton);
  if (record.replyButton !== undefined && !replyButton) return undefined;
  let continuation: PetLongTaskContinuationDecision | undefined;
  if (record.continuation !== undefined) {
    continuation = parseTaskContinuation(record.continuation);
    if (!continuation) return undefined;
  }
  let launch: PetLongTaskClosureDecision["launch"];
  if (record.launch !== undefined) {
    if (!record.launch || typeof record.launch !== "object" || Array.isArray(record.launch)) {
      return undefined;
    }
    const candidate = record.launch as Record<string, unknown>;
    if (
      typeof candidate.sessionId !== "string" ||
      !candidate.sessionId.trim() ||
      typeof candidate.at !== "number" ||
      !Number.isFinite(candidate.at) ||
      (candidate.taskId !== undefined && typeof candidate.taskId !== "string")
    ) {
      return undefined;
    }
    launch = {
      sessionId: candidate.sessionId.slice(0, 256),
      ...(typeof candidate.taskId === "string" && candidate.taskId
        ? { taskId: candidate.taskId.slice(0, 128) }
        : {}),
      at: candidate.at,
    };
  }
  return {
    key: record.key.trim().slice(0, 512),
    text: record.text.trim().slice(0, MAX_PET_LONG_TASK_SUMMARY_LENGTH),
    decidedAt: record.decidedAt,
    ...(record.replyTo &&
    typeof record.replyTo === "object" &&
    "userMessageId" in record.replyTo &&
    validRouteScope(record.replyTo.userMessageId, 512) &&
    "managerSessionId" in record.replyTo &&
    validRouteScope(record.replyTo.managerSessionId, 512)
      ? {
          replyTo: {
            userMessageId: record.replyTo.userMessageId,
            managerSessionId: record.replyTo.managerSessionId,
          },
        }
      : {}),
    ...(replyAttachmentPaths ? { replyAttachmentPaths } : {}),
    ...(replyButton ? { replyButton } : {}),
    ...(continuation ? { continuation } : {}),
    ...(launch ? { launch } : {}),
  };
}

/** Defensive parser used by durable hosts. Invalid rows are dropped independently. */
export function parsePetLongTask(value: unknown): PetLongTask | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    record.schemaVersion !== PET_LONG_TASK_SCHEMA_VERSION ||
    typeof record.id !== "string" ||
    !record.id ||
    typeof record.originClientMessageId !== "string" ||
    !record.originClientMessageId ||
    typeof record.objective !== "string" ||
    !record.objective ||
    typeof record.sessionId !== "string" ||
    !record.sessionId ||
    !isPetLongTaskStatus(record.status) ||
    !isPhase(record.phase) ||
    typeof record.attempt !== "number" ||
    !Number.isSafeInteger(record.attempt) ||
    record.attempt < 1 ||
    typeof record.revision !== "number" ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 1 ||
    typeof record.createdAt !== "number" ||
    typeof record.updatedAt !== "number"
  ) {
    return null;
  }
  const events = Array.isArray(record.events)
    ? record.events
        .map(parseEvent)
        .filter((event): event is PetLongTaskEvent => event !== null)
        .slice(-MAX_PET_LONG_TASK_EVENTS)
    : [];
  const completionTarget = normalizePetLongTaskCompletionTarget(record.completionTarget);
  const continuationDepth =
    typeof record.continuationDepth === "number" &&
    Number.isSafeInteger(record.continuationDepth) &&
    record.continuationDepth > 0
      ? record.continuationDepth
      : 0;
  const closureDecision = parseClosureDecision(record.closureDecision);
  const execution = executionFields(record);
  if (!execution || (record.submissionPending !== undefined && record.submissionPending !== true))
    return null;
  return {
    ...(record.status === "waiting" &&
    record.phase === "waiting-user" &&
    (record.runtimeWait === "approval" || record.runtimeWait === "input")
      ? { runtimeWait: record.runtimeWait }
      : {}),
    schemaVersion: PET_LONG_TASK_SCHEMA_VERSION,
    id: record.id.slice(0, 128),
    originClientMessageId: record.originClientMessageId.slice(0, 256),
    ...(typeof record.launchDigest === "string" && /^[a-f0-9]{64}$/.test(record.launchDigest)
      ? { launchDigest: record.launchDigest }
      : {}),
    ...(typeof record.requestClientMessageId === "string" && record.requestClientMessageId
      ? { requestClientMessageId: record.requestClientMessageId.slice(0, 256) }
      : {}),
    objective: record.objective.slice(0, 8_000),
    ...(typeof record.queuedInputVersion === "number" &&
      Number.isSafeInteger(record.queuedInputVersion) &&
      record.queuedInputVersion > 0 && { queuedInputVersion: record.queuedInputVersion }),
    workspacePath:
      typeof record.workspacePath === "string" ? record.workspacePath.slice(0, 4_096) : null,
    sessionId: record.sessionId.slice(0, 256),
    ...(isPetEstimateMinutes(record.estimatedMinutes)
      ? { estimatedMinutes: record.estimatedMinutes }
      : {}),
    ...execution,
    ...(record.submissionPending === true && { submissionPending: true as const }),
    ...(record.status === "interrupted" &&
      (record.waitInterruption === "pending" || record.waitInterruption === "reported") && {
        waitInterruption: record.waitInterruption,
      }),
    // Rows written before verificationMode existed were all launched with a
    // forced Goal. Preserve that meaning while new rows default to turn mode.
    verificationMode: record.verificationMode === "turn" ? "turn" : "goal",
    ...(typeof record.goalId === "string" && record.goalId && { goalId: record.goalId }),
    ...(completionTarget ? { completionTarget } : {}),
    ...(continuationDepth > 0 ? { continuationDepth } : {}),
    status: record.status,
    phase: record.phase,
    attempt: record.attempt,
    ...(execution.executionBinding &&
      typeof record.launchTurnId === "string" &&
      record.launchTurnId.trim() &&
      record.launchTurnId.length <= 256 && { launchTurnId: record.launchTurnId }),
    ...(record.backgroundRunId === record.runId &&
      typeof record.runId === "string" &&
      record.runId.length <= 256 && { backgroundRunId: record.runId }),
    ...(typeof record.runId === "string" && record.runId.length > 0 && record.runId.length <= 256
      ? { runId: record.runId }
      : {}),
    ...(typeof record.clientMessageId === "string" &&
    record.clientMessageId.length > 0 &&
    record.clientMessageId.length <= 256
      ? { clientMessageId: record.clientMessageId }
      : {}),
    revision: record.revision,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(typeof record.startedAt === "number" ? { startedAt: record.startedAt } : {}),
    ...(typeof record.completedAt === "number" ? { completedAt: record.completedAt } : {}),
    ...(typeof record.closureRecordedAt === "number"
      ? { closureRecordedAt: record.closureRecordedAt }
      : {}),
    ...(typeof record.workMemoryRecordedAt === "number"
      ? { workMemoryRecordedAt: record.workMemoryRecordedAt }
      : {}),
    ...(closureDecision ? { closureDecision } : {}),
    ...(validClosureClaim(record.closureClaim) ? { closureClaim: { ...record.closureClaim } } : {}),
    ...(typeof record.resultSummary === "string"
      ? { resultSummary: record.resultSummary.slice(0, MAX_PET_LONG_TASK_SUMMARY_LENGTH) }
      : {}),
    ...(typeof record.summary === "string"
      ? { summary: record.summary.slice(0, MAX_PET_LONG_TASK_SUMMARY_LENGTH) }
      : {}),
    ...(typeof record.waitingFor === "string"
      ? { waitingFor: record.waitingFor.slice(0, 500) }
      : {}),
    ...(typeof record.nextAction === "string"
      ? { nextAction: record.nextAction.slice(0, 500) }
      : {}),
    ...(typeof record.lastError === "string"
      ? { lastError: record.lastError.slice(0, 2_000) }
      : {}),
    artifacts: normalizeArtifacts(
      Array.isArray(record.artifacts) ? (record.artifacts as PetLongTaskArtifact[]) : [],
    ),
    events,
  };
}
