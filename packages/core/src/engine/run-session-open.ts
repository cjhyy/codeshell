/**
 * Session open — create-or-resume phase of Engine.runExclusive: the three
 * valid session shapes, clientMessageId claiming (duplicate submits return
 * early), user-message append, cold-start summary and the turnSeq bump.
 */
import { getCurrentSid, logger } from "../logging/logger.js";
import { isDeepStrictEqual } from "node:util";
import type { Message, SessionKind, SessionProjectBinding } from "../types.js";
import type { SessionBundle, SessionManager } from "../session/session-manager.js";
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
  cwd: string;
  sessionKind: SessionKind;
  transcriptReplay?: RunBehaviorProfile["transcriptReplay"];
  sessionWorkspaceProfile: string | undefined;
  projectBinding?: SessionProjectBinding;
  /** Standing brief resent by the host each turn until the Session persists it. */
  sessionBrief?: string;
  llmModel: string;
  llmProvider: string;
  modelConnectionId?: string;
  isSubAgent: boolean;
  origin: EngineConfig["origin"];
  costStore: EngineConfig["costStore"];
  cachedCompactedMessages: Message[] | undefined;
  onAgentDirectionsDelivered:
    | ((envelopeIds: NonNullable<EngineRunOptions["agentDirection"]>["envelopeIds"]) => void)
    | undefined;
}

export interface OpenedRunSession {
  session: SessionBundle;
  /** Existing transcript user-message event that opened this run. */
  runId: string;
  pendingRunInput: boolean;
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
  const pendingRunInput =
    (options?.injected === true || !!options?.nativePluginId) && options?.disableGoal !== true;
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
  let freshImageMessage: Message | undefined;
  let resumedFromDisk = false;
  let runId: string;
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
    resumedFromDisk = true;
    session = args.sessionManager.resumeForRun(options.sessionId, args.transcriptReplay);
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
    if (!session.state.project && args.projectBinding) {
      args.sessionManager.saveStateOrUpdateFields(session.state, { project: args.projectBinding });
    }
    const cachedCompacted = args.cachedCompactedMessages;
    messages = cachedCompacted ? [...cachedCompacted] : session.transcript.toMessages();
    // If the previous run was Ctrl+C'd or crashed between an assistant
    // tool_use and the matching tool_result being persisted, the
    // loaded sequence is invalid for OpenAI (which 400s on dangling
    // tool_calls). Patch synthetic tool_results so the next API call
    // doesn't fail before the turn even starts.
    const patched = patchOrphanedToolUses(messages);
    if (patched.gapsPatched > 0) {
      logger.warn("engine.resume.patched_orphaned_tool_uses", {
        sessionId: options.sessionId,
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
    // Append new user message
    const userMsg: Message = { role: "user", content: args.userMessageContent };
    if (!claimClientMessageId(session, options?.clientMessageId, "submit")) {
      const replayed = options?.clientMessageId
        ? session.transcript.findRunResultByClientMessageId(options.clientMessageId)
        : undefined;
      if (replayed) {
        logger.info("engine.client_message.result_replayed", {
          sessionId: session.state.sessionId,
          clientMessageId: options?.clientMessageId,
        });
        return { ok: false, result: replayed };
      }
      const usage = session.state.tokenUsage ?? {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      };
      return {
        ok: false,
        result: {
          // A crash or receipt-write failure can leave an accepted input with
          // no durable outcome. Keep deduplication (tools may already have run),
          // but never report an empty success for this unresolved attempt.
          text: "This input was already accepted, but no final result was saved. Restore the input and send it again to start a new attempt.",
          reason: "replay_incomplete",
          sessionId: session.state.sessionId,
          turnCount: session.state.turnCount ?? 0,
          usage: {
            promptTokens: usage.promptTokens ?? 0,
            completionTokens: usage.completionTokens ?? 0,
            totalTokens: usage.totalTokens ?? 0,
          },
        },
      };
    }
    if (args.parsedTask.hasImages) freshImageMessage = userMsg;
    messages.push(userMsg);
    runId = session.transcript.appendMessage("user", args.userMessageContent, {
      injected: options?.injected === true,
      pendingRunInput,
      clientMessageId: options?.clientMessageId,
      displayText: options?.displayText?.trim() || undefined,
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
    }).id;
    if (options?.agentDirection) {
      args.onAgentDirectionsDelivered?.(options.agentDirection.envelopeIds);
    }
  } else {
    // Cold start: shape (2) reuses the host-supplied sid; shape (3)
    // lets sessionManager generate one with nanoid.
    session = args.sessionManager.create(
      args.cwd,
      args.llmModel,
      args.llmProvider,
      options?.sessionId,
      args.isSubAgent ? getCurrentSid() : undefined,
      args.isSubAgent ? "subagent" : args.origin,
      args.sessionKind,
      options?.ephemeral === true,
      continuation,
    );
    if (args.projectBinding) {
      args.sessionManager.saveStateOrUpdateFields(session.state, { project: args.projectBinding });
    }
    const userMsg: Message = { role: "user", content: args.userMessageContent };
    claimClientMessageId(session, options?.clientMessageId, "submit");
    if (args.parsedTask.hasImages) freshImageMessage = userMsg;
    messages = [userMsg];
    runId = session.transcript.appendMessage("user", args.userMessageContent, {
      injected: options?.injected === true,
      pendingRunInput,
      clientMessageId: options?.clientMessageId,
      displayText: options?.displayText?.trim() || undefined,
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
    }).id;
    if (options?.agentDirection) {
      args.onAgentDirectionsDelivered?.(options.agentDirection.envelopeIds);
    }
    // Save first user message as session summary — text only. The summary
    // shows up in the session list; "[image]" is more informative than a
    // truncated `[object Object]` when the prompt was purely visual.
    const summarySrc =
      options?.displayText?.trim() ||
      (args.parsedTask.hasImages
        ? args.parsedTask.text ||
          `[image${args.parsedTask.images.length > 1 ? `s × ${args.parsedTask.images.length}` : ""}]`
        : args.taskText);
    session.state.summary = summarySrc.slice(0, 80).replace(/\n/g, " ");
    args.sessionManager.saveStateOrUpdateFields(session.state, {
      summary: session.state.summary,
    });
  }

  // Bump the conversation-turn counter: this user message starts a new turn.
  // One user message = one turn, regardless of how many turn-loop iterations
  // or tool calls it spans. File-history snapshots taken below are tagged
  // with this value so `/undo` reverts exactly this turn's file changes.
  // (Both resume and cold-start paths converge here.)
  if (
    args.sessionWorkspaceProfile &&
    session.state.workspaceProfile !== args.sessionWorkspaceProfile
  ) {
    session.state.workspaceProfile = args.sessionWorkspaceProfile;
    args.sessionManager.saveStateOrUpdateFields(session.state, {
      workspaceProfile: args.sessionWorkspaceProfile,
    });
  }
  // Same first-write-wins shape as the profile binding: the host resends the
  // standing brief every turn (a planned Session has no state yet), so persist it
  // once and let later turns read it from state.
  if (args.sessionBrief && session.state.sessionBrief !== args.sessionBrief) {
    session.state.sessionBrief = args.sessionBrief;
    args.sessionManager.saveStateOrUpdateFields(session.state, {
      sessionBrief: args.sessionBrief,
    });
  }
  // Derive the predecessor and turn sequence from the same successful CAS that
  // publishes this run. The earlier resume snapshot may predate another opener.
  // Model identity belongs to this same claim; duplicates return above without relabeling it.
  const actualModel = {
    model: args.llmModel,
    provider: args.llmProvider,
    modelConnectionId: args.modelConnectionId,
  };
  const finish = (previousRunId: string | undefined): OpenRunSessionResult => ({
    ok: true,
    opened: {
      session,
      runId,
      pendingRunInput,
      previousRunId,
      messages,
      freshImageMessage,
      resumedFromDisk,
      claimClientMessageId,
      releaseClientMessageId: (id) => {
        claimedClientMessageIds.delete(id);
      },
    },
  });
  if (claim) {
    return args.sessionManager
      .startSessionRunWhenAvailable(session.state, runId, options?.clientMessageId, actualModel, {
        ...claim,
        signal: options?.signal,
      })
      .then(finish);
  }
  return finish(
    args.sessionManager.startSessionRun(
      session.state,
      runId,
      options?.clientMessageId,
      actualModel,
    ),
  );
}
