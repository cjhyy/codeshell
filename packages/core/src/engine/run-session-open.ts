import { needsInputAdmission } from "../session/run-input-admission.js";
/**
 * Session open — create-or-resume phase of Engine.runExclusive: the three
 * valid session shapes, clientMessageId claiming (duplicate submits return
 * early), user-message append, cold-start summary and the turnSeq bump.
 */
import { turnScope, type ScopedModelIntent } from "./configured-text-model.js";
import { getCurrentSid, logger } from "../logging/logger.js";
import { isDeepStrictEqual } from "node:util";
import type { Message, PermissionMode, SessionKind, SessionProjectBinding } from "../types.js";
import { RunInputAlreadyAccepted } from "../session/run-input-commit.js";
import { historyAttachmentInput } from "../session/history-attachments.js";
import type { SessionBundle, SessionManager } from "../session/session-manager.js";
import {
  assertSessionProfileCurrent,
  type SessionRunProfileBinding,
} from "../session/profile-choice.js";
import { parseSubAgentContinuation } from "../session/subagent-continuation.js";
import { SessionError } from "../exceptions.js";
import { patchOrphanedToolUses } from "./patch-orphaned-tools.js";
import type { ParsedTask } from "./parse-task.js";
import type { buildRunUserMessageContent } from "./run-image-input.js";
import type { EngineConfig, EngineResult } from "./types.js";
import type { EngineRunOptions, RunBehaviorProfile } from "./run-types.js";

export interface OpenRunSessionArgs {
  sessionManager: SessionManager;
  options: EngineRunOptions | undefined;
  parsedTask: ParsedTask;
  taskText: string;
  userMessageContent: ReturnType<typeof buildRunUserMessageContent>;
  attachmentDisplayText?: string;
  cwd: string;
  sessionKind: SessionKind;
  transcriptReplay?: RunBehaviorProfile["transcriptReplay"];
  profileBinding?: SessionRunProfileBinding;
  projectBinding?: SessionProjectBinding;
  projectTrusted?: boolean;
  /** Standing brief resent by the host each turn until the Session persists it. */
  sessionBrief?: string;
  ownPermission?: PermissionMode;
  llmModel: string;
  llmProvider: string;
  modelConnectionId?: string;
  isSubAgent: boolean;
  origin: EngineConfig["origin"];
  costStore: EngineConfig["costStore"];
  cachedCompactedMessages: ((session: SessionBundle) => Message[] | undefined) | undefined;
  onAgentDirectionsDelivered:
    | ((envelopeIds: NonNullable<EngineRunOptions["agentDirection"]>["envelopeIds"]) => void)
    | undefined;
}

export interface OpenedRunSession {
  session: SessionBundle;
  /** Existing transcript user-message event that opened this run. */
  runId: string;
  pendingRunInput: boolean;
  pendingSummary?: string;
  previousRunId?: string;
  messages: Message[];
  freshImageMessage: Message | undefined;
  resumedFromDisk: boolean;
  claimClientMessageId: (
    bundle: SessionBundle,
    clientMessageId: string | undefined,
    source: "submit" | "steer",
  ) => boolean;
  releaseClientMessageId: (clientMessageId: string) => void;
}

export type OpenRunSessionResult =
  | { ok: true; opened: OpenedRunSession }
  | { ok: false; result: EngineResult };

export function openRunSession(args: OpenRunSessionArgs): OpenRunSessionResult;
export function openRunSession(
  args: OpenRunSessionArgs,
  claim: { assertCurrent?: () => void },
): OpenRunSessionResult | Promise<OpenRunSessionResult>;
export function openRunSession(
  args: OpenRunSessionArgs,
  claim?: { assertCurrent?: () => void },
): OpenRunSessionResult | Promise<OpenRunSessionResult> {
  const { options } = args;
  // Keep the durable resume identity independent of the physical provider of a
  // single turn, including during the claim and an abrupt worker exit.
  const baseline = (options?.configuredModel as ScopedModelIntent | undefined)?.[turnScope]
    ?.baseline;
  // A reservation proves receipt, not that the conditional Goal was applied.
  // A conflict must not turn its rejected objective into the next user's prompt.
  const pendingRunInput = needsInputAdmission(options);
  const continuation =
    options?.subAgentContinuation === undefined
      ? undefined
      : parseSubAgentContinuation(options.subAgentContinuation, getCurrentSid());
  if (options?.subAgentContinuation !== undefined && (!args.isSubAgent || !continuation)) {
    throw new SessionError("Invalid sub-agent continuation metadata or parent ownership");
  }
  const claimedClientMessageIds = new Set<string>();

  let session: SessionBundle;
  let messages: Message[];
  const userMessage: Message = { role: "user", content: args.userMessageContent };
  let resumedFromDisk = false;
  const claimClientMessageId = (
    bundle: SessionBundle,
    clientMessageId: string | undefined,
    source: "submit" | "steer",
  ): boolean => {
    if (!clientMessageId) return true;
    if (
      claimedClientMessageIds.has(clientMessageId) ||
      bundle.transcript.hasClientMessageId(clientMessageId)
    ) {
      logger.info("engine.client_message.duplicate_ignored", {
        sessionId: bundle.state.sessionId,
        clientMessageId,
        source,
      });
      return false;
    }
    claimedClientMessageIds.add(clientMessageId);
    return true;
  };

  if (options?.sessionId && args.sessionManager.exists(options.sessionId)) {
    if (options.mobileGoalBase === null && !options.goalWrite)
      throw new SessionError("Goal session was created concurrently. Refresh the session.");
    resumedFromDisk = true;
    session = args.sessionManager.resumeForRun(options.sessionId, args.transcriptReplay);
    if (session.state.sessionId !== options.sessionId) {
      throw new SessionError(`Session state identity mismatch for ${options.sessionId}`);
    }
    const persisted = parseSubAgentContinuation(
      session.state.subAgentContinuation,
      session.state.parentSessionId,
    );
    if (persisted?.worktree && !continuation) {
      throw new SessionError("Resume the isolated sub-agent through its parent session");
    }
    if (continuation) {
      if (
        session.state.parentSessionId !== continuation.parentSessionId ||
        (session.state.subAgentContinuation !== undefined &&
          (!persisted || !isDeepStrictEqual(persisted, continuation)))
      ) {
        throw new SessionError("Sub-agent continuation cannot change its parent or frozen scope");
      }
      // Legacy same-process callers may hold a trusted scope without a durable
      // snapshot. Do not invent or replace persisted authority on resume.
    }
    messages = replayHistory(session, args, args.cachedCompactedMessages?.(session));
    if (!claimClientMessageId(session, options?.clientMessageId, "submit")) {
      return replayDuplicate(session, options?.clientMessageId);
    }
    if (args.profileBinding) assertSessionProfileCurrent(session.state, args.profileBinding);
  } else {
    if (options?.goalWrite)
      throw new SessionError("Goal session was removed. Refresh the session.");
    // Cold start: shape (2) reuses the host-supplied sid; shape (3)
    // lets sessionManager generate one with nanoid.
    const capture = options?.captureSessionV2Creation;
    session = args.sessionManager.create(
      args.cwd,
      baseline?.model ?? args.llmModel,
      baseline?.provider ?? args.llmProvider,
      options?.sessionId,
      args.isSubAgent ? getCurrentSid() : undefined,
      args.isSubAgent ? "subagent" : args.origin,
      args.sessionKind,
      options?.ephemeral === true,
      continuation,
      {
        project: args.projectBinding,
        capture: !!capture,
        ...(typeof capture === "string" && {
          proof: {
            id: capture,
            origin: options?.trigger === "host_message" && options.sessionMessageOrigin === "hub"
              ? "hub" : args.origin === "automation" ? "automation" : "desktop",
            runtime: "native",
          },
        }),
      },
    );
    if (options?.mobileGoalBase === null && !options.goalWrite)
      options.goalWrite = args.sessionManager.captureGoalWrite(session.state.sessionId, null);
    claimClientMessageId(session, options?.clientMessageId, "submit");
    messages = [];
  }

  messages.push(userMessage);
  const input = session.transcript.prepareMessage("user", args.userMessageContent, {
    injected: options?.injected === true,
    backgroundResultIds: options?.injected ? options.backgroundDelivery?.ids : undefined,
    pendingRunInput,
    sessionInputToken: options?.sessionInputToken,
    clientMessageId: options?.clientMessageId,
    displayText: options?.displayText?.trim() || undefined,
    historyAttachments: historyAttachmentInput(
      options?.attachments,
      session.state.sessionId,
      options?.displayText ?? args.attachmentDisplayText,
    ),
    ...(options?.nativePluginId
      ? {
          authority: "agent" as const,
          source: "native-plugin" as const,
          nativePluginId: options.nativePluginId,
        }
      : {}),
    ...(options?.agentDirection
      ? {
          authority: "agent" as const,
          source: "agent-direction" as const,
          envelopeIds: options.agentDirection.envelopeIds,
          correlationIds: options.agentDirection.correlationIds,
        }
      : {}),
  });
  const runId = input.id;
  const admission = {
    transcript: session.transcript,
    event: input,
    project: args.projectBinding,
    projectTrusted: args.projectTrusted,
    sessionBrief: args.sessionBrief,
    sessionMessagePlan: options?.sessionMessagePlan,
    sessionMessageTeamId: options?.trigger === "host_message" ? options.sessionMessageTeamId : undefined,
    ownPermission: args.ownPermission,
    replay: {
      mode: args.transcriptReplay,
      refresh(state: SessionBundle["state"], transcript: SessionBundle["transcript"]) {
        messages = replayHistory({ state, transcript }, args);
        messages.push(userMessage);
        session.transcript = transcript;
      },
    },
    summary:
      !pendingRunInput && !session.state.runId && session.state.summary === undefined
        ? firstInputSummary(args)
        : undefined,
  };

  // Bump the conversation-turn counter: this user message starts a new turn.
  // One user message = one turn, regardless of how many turn-loop iterations
  // or tool calls it spans. File-history snapshots taken below are tagged
  // with this value so `/undo` reverts exactly this turn's file changes.
  // (Both resume and cold-start paths converge here.)
  // Derive the predecessor and turn sequence from the same successful CAS that
  // publishes this run. The earlier resume snapshot may predate another opener.
  // Model identity belongs to this same claim; duplicates return above without relabeling it.
  const actualModel = baseline ?? {
    model: args.llmModel,
    provider: args.llmProvider,
    modelConnectionId: args.modelConnectionId,
  };
  const finish = (previousRunId: string | undefined): OpenRunSessionResult => {
    if (options?.agentDirection) {
      args.onAgentDirectionsDelivered?.(options.agentDirection.envelopeIds);
    }
    return {
      ok: true,
      opened: {
        session,
        runId,
        pendingRunInput,
        pendingSummary:
          pendingRunInput && !previousRunId && !session.state.summary
            ? firstInputSummary(args)
            : undefined,
        previousRunId,
        messages,
        freshImageMessage: args.parsedTask.hasImages ? userMessage : undefined,
        resumedFromDisk,
        claimClientMessageId,
        releaseClientMessageId: (id) => {
          claimedClientMessageIds.delete(id);
        },
      },
    };
  };
  const reject = (error: unknown): OpenRunSessionResult => {
    if (!(error instanceof RunInputAlreadyAccepted)) throw error;
    if (error.audit) {
      return duplicateResult(error.audit.state, options?.clientMessageId, error.audit.result);
    }
    return replayDuplicate(
      args.sessionManager.resume(session.state.sessionId),
      options?.clientMessageId,
    );
  };
  if (claim) {
    return args.sessionManager
      .startSessionRunWhenAvailable(session.state, runId, options?.clientMessageId, actualModel, {
        ...claim,
        profileBinding: args.profileBinding,
        admission,
        signal: options?.signal,
      })
      .then(finish, reject);
  }
  try {
    return finish(
      args.sessionManager.startSessionRun(
        session.state,
        runId,
        options?.clientMessageId,
        actualModel,
        undefined,
        undefined,
        args.profileBinding,
        admission,
      ),
    );
  } catch (error) {
    return reject(error);
  }
}

function replayHistory(
  session: SessionBundle,
  args: OpenRunSessionArgs,
  cachedCompacted?: Message[],
): Message[] {
  const replay = cachedCompacted ? [...cachedCompacted] : session.transcript.toMessages();
  // If the previous run was Ctrl+C'd or crashed between an assistant
  // tool_use and the matching tool_result being persisted, the
  // loaded sequence is invalid for OpenAI (which 400s on dangling
  // tool_calls). Patch synthetic tool_results so the next API call
  // doesn't fail before the turn even starts.
  const patched = patchOrphanedToolUses(replay);
  if (patched.gapsPatched > 0) {
    logger.warn("engine.resume.patched_orphaned_tool_uses", {
      sessionId: session.state.sessionId,
      gaps: patched.gapsPatched,
      toolResults: patched.toolResultsInjected,
    });
  }
  // Restore cost state from previous session, if the caller injected a store
  if (session.state.costState && args.costStore) {
    const cost = session.state.costState;
    const legacy = cost.kind === "usage-ledger" ? cost.legacyStore : cost;
    if (legacy !== undefined) args.costStore.restore(legacy);
  }
  return replay;
}

/** The Session list previews the first accepted input as plain text. */
function firstInputSummary(args: OpenRunSessionArgs): string {
  const { hasImages, text, images } = args.parsedTask;
  const source =
    args.options?.displayText?.trim() ||
    (hasImages
      ? text || `[image${images.length > 1 ? `s × ${images.length}` : ""}]`
      : args.taskText);
  return source.slice(0, 80).replace(/\n/g, " ");
}

function replayDuplicate(
  session: SessionBundle,
  clientMessageId: string | undefined,
): OpenRunSessionResult {
  const replayed = clientMessageId
    ? session.transcript.findRunResultByClientMessageId(clientMessageId)
    : undefined;
  return duplicateResult(session.state, clientMessageId, replayed);
}

function duplicateResult(
  state: SessionBundle["state"],
  clientMessageId: string | undefined,
  replayed: EngineResult | undefined,
): OpenRunSessionResult {
  if (replayed) {
    logger.info("engine.client_message.result_replayed", {
      sessionId: state.sessionId,
      clientMessageId,
    });
    return { ok: false, result: { ...replayed, replayed: true } };
  }
  return {
    ok: false,
    result: {
      // A crash or receipt-write failure can leave an accepted input with
      // no durable outcome. Keep deduplication (tools may already have run),
      // but never report an empty success for this unresolved attempt.
      text: "This input was already accepted, but no final result was saved. Restore the input and send it again to start a new attempt.",
      reason: "replay_incomplete",
      sessionId: state.sessionId,
      // No receipt means no attributable usage, even if a later run has finished.
      // Leave the session totals intact and keep the outcome explicitly unknown.
      turnCount: 0,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    },
  };
}
