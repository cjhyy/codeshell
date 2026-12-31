import {
  builtinExternalRuntimes,
  runtimeUsageAccounting,
  textWithAttachmentReferences,
  type ExternalRuntimeKind,
  type ExternalRuntimeTurnInput,
} from "../index.js";
import {
  openExternalRuntimeSession,
  persistExternalRuntimeModel,
} from "./external-runtime-session-setup.js";
import { preserveLegacyAcpTarget } from "./external-runtime-binding-identity.js";
import { dlog } from "./log.js";
import { boundedTerminalText } from "./external-terminal-text.js";
import { captureExternalRuntimeUsage } from "./external-runtime-usage.js";
import {
  announcesUserMessage,
  type ExternalRunEnvelope,
  type SessionRunTrigger,
} from "./external-runtime-run-envelope.js";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import {
  SessionManager,
  type ContentBlock,
  type StreamEvent,
  type TerminalReason,
  type TokenUsage,
  type TurnCompletionKind,
} from "@cjhyy/code-shell-core/extension";
import {
  type TranscriptEvent,
  type SessionProjectBinding,
  type SessionState,
  type ToolResult,
  SessionOutputJournal,
  SessionOutputPublisher,
  readOutputJournal,
  OutputDeltaJournal,
  isStreamDelta,
  outputFailureMessage,
  outputUserMessage,
  createRunTiming,
  normalizeCumulativeUsageCounters,
  isEphemeralSessionState,
  type HistoryAttachmentInput,
} from "@cjhyy/code-shell-core/extension/host";
import type { ExternalMemorySnapshot } from "./external-runtime-memory.js";

import {
  findExternalSubmissionReceipt,
  type ExternalRuntimeReceipt,
  type ExternalRuntimeTurnOutcome,
} from "./external-runtime-receipt.js";

type RecordedExternalRuntimeTurnInput = ExternalRuntimeTurnInput & {
  /** Main-owned display projection, without copying image bytes into the journal. */
  transcriptContent?: string;
  sessionInputToken?: string;
  historyAttachments?: HistoryAttachmentInput;
};
type GoalReplyClaim = NonNullable<SessionState["externalGoalReply"]>;
export type RecordedRunningGoalReply = { claim: GoalReplyClaim; user: TranscriptEvent };
export type GoalReplyIntent = Pick<
  GoalReplyClaim,
  "operationId" | "questionDigest" | "inputDigest" | "deviceId" | "decision"
>;

interface UsageSnapshot {
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export type { ExternalRuntimeTurnOutcome } from "./external-runtime-receipt.js";

/** Bounded inline receipt payload. Larger output remains addressable by its logical run. */
const MAX_RECEIPT_PAYLOAD_BYTES = 256 * 1024;

export { findExternalSubmissionReceipt } from "./external-runtime-receipt.js";

/**
 * Persists an externally-driven turn into the same transcript/state files the
 * native Engine owns, so replay, switching backends and app restart all see one
 * canonical conversation instead of a renderer-only shadow.
 */
export class ExternalRuntimeSessionRecorder {
  private readonly manager = new SessionManager();
  private createdAt?: number;
  readonly creation: ReturnType<typeof openExternalRuntimeSession>["creation"];
  private readonly independentOutput = new SessionOutputPublisher(
    () => this.manager.getStorageDir(),
    "host",
  );
  readonly transcript;
  private readonly directoryIdentity: { dev: number; ino: number };
  private readonly cwd: string;
  private readonly startedAt: number;
  private readonly accountingSessionId: string | undefined;
  private journal: SessionOutputJournal | undefined;
  private runId: string | undefined;
  private submissionId: string | undefined;
  private recordUsage: ReturnType<typeof captureExternalRuntimeUsage> | undefined;
  private usageReported = false;
  private usageComplete = true;
  /** What the whole logical run reported so far, across its provider rounds. */
  private runUsage: TokenUsage | undefined;
  private cacheReadReported = false;
  private cacheCreationReported = false;
  /** The native run envelope (trigger, run identity, outcome) on this Session's output. */
  envelope: ExternalRunEnvelope | undefined;
  /** The run this submission's `runId` replaced, and the submission's own id (`session_started`). */
  private runClientMessageId?: string;
  private runInputDigest?: string;
  private takeProfileResult?: () => Record<string, unknown> | undefined;
  private readonly receipts = new Map<string, Record<string, unknown>>();
  private readonly receiptOperations = new Map<string, string | null>();
  private runOrigin: { previousRunId?: string; clientMessageId?: string } = {};
  private runClosed = true;
  /** The current run durably committed its terminal and receipt (commitTerminal). */
  private terminalCommitted = false;
  /** Journal cursor of the committed terminal, for a later tail verification. */
  private terminalCursor: string | undefined;
  private awaitingGoalReply = false;
  private runTiming: ReturnType<typeof createRunTiming> | undefined;
  private persistenceFailed = false;
  private boundaryId: string | undefined;
  /** Streamed deltas: live now, journaled as merged runs with the next durable event. */
  private deltaJournal: OutputDeltaJournal | undefined;
  private live: { publish(event: StreamEvent): void; failed(error: unknown): void } = {
    publish: () => {},
    failed: () => {},
  };

  private textBuffer = "";
  private draft?: { id: string; length: number };
  private finalText = "";
  /** The text after the last tool call: the run's final answer (`turn_complete.text`). */
  private replyText = "";
  private titleRun?: string;
  private titleReply = "";
  private pendingToolBlocks: ContentBlock[] = [];
  /**
   * Tool calls opened but not yet written to the append-only transcript, keyed
   * by tool call id. Held until the arguments settle (a tool_use_args_delta, or
   * the tool resolving) so the persisted record carries the real input rather
   * than the runtime's empty opening snapshot.
   */
  private readonly deferredToolUses = new Map<
    string,
    { toolName: string; args: Record<string, unknown>; block: ContentBlock }
  >();
  private readonly unresolvedTools = new Map<string, { toolName: string; question: boolean }>();
  private usage: UsageSnapshot = {
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };
  private usageAtTurnStart: UsageSnapshot = { ...this.usage };
  private providerCumulative: Partial<UsageSnapshot> = {};
  private providerBaseline: Partial<UsageSnapshot> = {};
  private contextAnchorPromptTokens = 0;
  private lastError: string | undefined;
  private outcome: ExternalRuntimeTurnOutcome | undefined;
  /** Mimi reports a failed run's text as its error; streamed prose there is progress. */
  private readonly failureTextIsErrorOnly: boolean;

  constructor(
    private readonly sessionId: string,
    cwd: string,
    private readonly model: string,
    private readonly provider: ExternalRuntimeKind,
    projectBinding?: SessionProjectBinding,
    sessionKind = "work",
    private readonly usageAccounting = runtimeUsageAccounting(
      builtinExternalRuntimes.get(provider)!,
    ),
    intent?: import("./external-runtime-start-request.js").ExternalRuntimeStartRequest["creation"],
  ) {
    this.failureTextIsErrorOnly = sessionKind === "pet";
    const bundle = openExternalRuntimeSession(
      this.manager,
      sessionId,
      cwd,
      model,
      provider,
      sessionKind,
      projectBinding,
      intent,
    );
    this.creation = bundle.creation;
    if (bundle.created) this.createdAt = bundle.state.startedAt;
    this.transcript = bundle.transcript;
    for (const { data } of this.transcript.getEvents("external_run_result"))
      this.rememberReceipt(data);
    this.cwd = bundle.state.cwd;
    this.startedAt = bundle.state.startedAt;
    const accountingSessionId = bundle.state.costState?.accountingSessionId;
    this.accountingSessionId =
      typeof accountingSessionId === "string" ? accountingSessionId : undefined;
    this.manager.registerSessionGeneration(sessionId);
    const directory = lstatSync(join(this.manager.getStorageDir(), sessionId));
    this.directoryIdentity = { dev: directory.dev, ino: directory.ino };
    if (provider !== "acp") {
      this.assertBindingOwner();
      preserveLegacyAcpTarget(bundle.state);
      persistExternalRuntimeModel(this.manager, sessionId, bundle.state, model, provider);
    }
  }

  private registered = false;

  async registerReady(
    service: import("./external-runtime-service-deps.js").ExternalRuntimeServiceDeps["creation"],
    acceptedOccurrence?: string,
  ) {
    if (!service || this.registered || this.creation?.occurrence !== acceptedOccurrence) return;
    this.assertBindingOwner();
    if (this.creation) await service.external(this.creation);
    else
      await service
        .confirmRuntime?.({
          sessionId: this.sessionId,
          runtime: this.provider,
          createdAt: this.startedAt,
        })
        .catch(service.failed);
    this.assertBindingOwner();
    this.registered = true;
  }

  assertBindingOwner(): void {
    this.assertOwner(false);
  }

  confirmRuntimeModel(): void {
    this.assertBindingOwner();
    persistExternalRuntimeModel(
      this.manager,
      this.sessionId,
      this.manager.readSessionState(this.sessionId)!,
      this.model,
      this.provider,
    );
  }

  private rememberReceipt(data: Record<string, unknown>): void {
    const { version, turnId, operationId } = data;
    if (version !== 1 || typeof turnId !== "string") return;
    this.receipts.set(turnId, data);
    if (typeof operationId !== "string" || !operationId) return;
    const prior = this.receiptOperations.get(operationId);
    this.receiptOperations.set(
      operationId,
      prior === undefined || prior === turnId ? turnId : null,
    );
  }

  hasSubmission(operationId: string | undefined): boolean {
    return (
      !!operationId &&
      (this.transcript.hasClientMessageId(operationId) || this.receiptOperations.has(operationId))
    );
  }

  assertNewSubmission(input: RecordedExternalRuntimeTurnInput): void {
    if (this.hasSubmission(input.clientMessageId))
      throw new Error(
        "External submission clientMessageId was already recorded; refusing to repeat it",
      );
  }

  /** A legacy or incomplete submission still owns its ID, even without a replayable receipt. */
  submissionReceipt(
    input: RecordedExternalRuntimeTurnInput,
    inputDigest: string | undefined,
  ): ExternalRuntimeTurnOutcome | undefined {
    if (!input.clientMessageId) return undefined;
    const accepted = this.transcript.findMessageByClientId(input.clientMessageId);
    const orphanTurn = accepted ? undefined : this.receiptOperations.get(input.clientMessageId);
    return findExternalSubmissionReceipt(
      this.sessionId,
      accepted,
      input,
      inputDigest,
      (turnId) => this.receipts.get(turnId),
      orphanTurn === undefined
        ? undefined
        : {
            turnId: orphanTurn ?? undefined,
            record: orphanTurn ? this.receipts.get(orphanTurn) : undefined,
          },
    );
  }

  hasRecordedGoalQuestion(questionDigest: string): boolean {
    return this.transcript
      .getEvents("message")
      .some(
        (row) =>
          row.data.source === "goal-control" &&
          (row.data.externalRuntimeSubmission as { inputDigest?: string } | undefined)
            ?.inputDigest === questionDigest,
      );
  }

  recordedGoalReply(questionDigest: string): GoalReplyClaim | undefined {
    const state = this.manager.readSessionState(this.sessionId);
    const claim = state?.externalGoalReply;
    if (
      state?.runId &&
      claim?.questionDigest === questionDigest &&
      (claim.runId === state.runId || claim.sourceRunId === state.runId)
    )
      return claim;
  }

  admitGoalInput(id: string) {
    this.transcript.admitRunInput(id);
  }

  recordGoalReply(text: string, intent: GoalReplyIntent, sessionInputToken?: string) {
    this.assertOwner();
    const sourceRunId = this.runId!;
    this.assertNewSubmission({ text, clientMessageId: intent.operationId });
    if (this.hasRecordedGoalQuestion(intent.questionDigest))
      throw new Error("A response is already recorded for this Goal question.");
    this.flushDeltas();
    const before = readOutputJournal(this.manager.getStorageDir(), this.sessionId, {
      maxFrames: 1,
    });
    if (before.status !== "ok") throw new Error("Cannot stage a Goal reply on incomplete output");
    const user = this.transcript.appendMessage("user", text, {
      clientMessageId: intent.operationId,
      displayText: text,
      source: "goal-control",
      ...(sessionInputToken && { sessionInputToken, pendingRunInput: true }),
      externalRuntimeSubmission: { inputDigest: intent.questionDigest, sourceRunId },
    });
    this.transcript.sync();
    const event = this.appendDurable({
      ...outputUserMessage(user.data, this.sessionId, this.cwd),
      // The answer has its own operation id but continues the provider's open run.
      runId: sourceRunId,
      timestamp: user.timestamp,
    });
    const claim: GoalReplyClaim = {
      ...intent,
      runId: user.id,
      sourceRunId,
      after: before.through,
      phase: "recording",
    };
    this.manager.updateSessionRunState(this.sessionId, sourceRunId, () => ({
      externalGoalReply: claim,
    }));
    return { claim, event };
  }

  recordedRunningReplyRow(claim: GoalReplyClaim, text: string): TranscriptEvent {
    this.assertOwner(false);
    const row = this.transcript.findMessageByClientId(claim.operationId);
    if (
      !row ||
      row.id !== claim.runId ||
      row.data.source !== "goal-control" ||
      row.data.role !== "user" ||
      row.data.content !== text ||
      (row.data.externalRuntimeSubmission as { inputDigest?: string } | undefined)?.inputDigest !==
        claim.questionDigest
    )
      throw new Error("Recorded Goal reply does not match its transcript");
    const page = readOutputJournal(this.manager.getStorageDir(), this.sessionId, {
      after: claim.after,
      maxFrames: 1,
    });
    const frame = page.frames[0];
    if (
      page.status !== "ok" ||
      page.uncommittedTail ||
      frame?.runId !== claim.sourceRunId ||
      frame?.event?.type !== "session_user_message" ||
      frame.event.clientMessageId !== claim.operationId
    )
      throw new Error("Recorded Goal reply is missing from output");
    return row;
  }

  recordControlOutput(event: StreamEvent): StreamEvent {
    if (this.runClosed) throw new Error("Session output run is closed");
    return this.appendDurable(event);
  }

  /** Background/control output belongs to this Session, even after its run closes. */
  recordIndependentOutput(event: StreamEvent): StreamEvent {
    this.assertOwner(false);
    if (this.persistenceFailed || this.transcript.flushFailed())
      throw new Error("Session output recovery is incomplete");
    return this.independentOutput.project(this.sessionId, event) as StreamEvent;
  }

  beginTurn(
    input: RecordedExternalRuntimeTurnInput,
    continueRun?: boolean,
    trigger?: SessionRunTrigger,
    inputDigest?: string,
    takeProfileResult?: () => Record<string, unknown> | undefined,
    reply?: GoalReplyIntent,
  ): StreamEvent;
  beginTurn(
    input: RecordedExternalRuntimeTurnInput,
    continueRun: boolean,
    trigger: SessionRunTrigger | undefined,
    inputDigest: string | undefined,
    takeProfileResult: (() => Record<string, unknown> | undefined) | undefined,
    reply: GoalReplyIntent | undefined,
    resumedReply: RecordedRunningGoalReply | undefined,
  ): StreamEvent | undefined;
  beginTurn(
    input: RecordedExternalRuntimeTurnInput,
    continueRun = false,
    trigger?: SessionRunTrigger,
    inputDigest?: string,
    takeProfileResult?: () => Record<string, unknown> | undefined,
    reply?: GoalReplyIntent,
    resumedReply?: RecordedRunningGoalReply,
  ): StreamEvent | undefined {
    if (!resumedReply) this.assertNewSubmission(input);
    this.assertOwner(continueRun);
    if (this.persistenceFailed) throw new Error("Session output recovery is incomplete");
    const before =
      reply &&
      readOutputJournal(this.manager.getStorageDir(), this.sessionId, {
        maxFrames: 1,
      });
    if (before && before.status !== "ok" && before.status !== "unavailable")
      throw new Error("Cannot stage a Goal reply on incomplete output");
    this.resetTurn(continueRun, trigger, takeProfileResult);
    const persistedText = input.transcriptContent ?? textWithAttachmentReferences(input);
    const previousEventId = this.transcript.lastEvent?.id;
    const user =
      resumedReply?.user ??
      this.transcript.appendMessage("user", persistedText, {
        ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
        ...(input.displayText ? { displayText: input.displayText } : {}),
        ...(input.injected === true ? { injected: true } : {}),
        ...(!continueRun
          ? {
              externalRuntimeSubmission: { inputDigest },
              sessionInputToken: input.sessionInputToken,
              ...(reply && input.sessionInputToken && { pendingRunInput: true }),
              ...(input.sessionInputToken &&
                !input.injected && { historyAttachments: input.historyAttachments }),
            }
          : {}),
      });
    this.submissionId = user.id;
    if (!continueRun) {
      const state = this.manager.readSessionState(this.sessionId);
      if (!state) throw new Error("Session no longer exists");
      this.runClientMessageId = input.clientMessageId;
      this.runInputDigest = inputDigest;
      this.runOrigin = {
        ...(state.runId ? { previousRunId: state.runId } : {}),
        // Only an announced message has a bubble its run can be folded under.
        ...(input.clientMessageId && announcesUserMessage(input)
          ? { clientMessageId: input.clientMessageId }
          : {}),
      };
      this.titleRun =
        !state.runId &&
        !state.turnCount &&
        !input.injected &&
        state.kind === "work" &&
        !state.ephemeral
          ? user.id
          : undefined;
      this.runId = user.id;
      this.runClosed = false;
      this.terminalCommitted = false;
      this.awaitingGoalReply = !!reply;
      this.manager.startSessionRun(
        state,
        user.id,
        input.clientMessageId,
        undefined,
        undefined,
        resumedReply
          ? { ...resumedReply.claim, phase: "accepted" }
          : reply && { ...reply, after: before?.through },
      );
    }
    // A failed user write must stop the physical CLI request, even though the
    // ordinary Transcript append API deliberately reports failures as sticky state.
    this.transcript.sync();
    this.manager.updateSessionRunState(this.sessionId, this.runId!, (state) => {
      const summaryText = (state.kind === "pet" ? persistedText : input.text).trim();
      return {
        status: "active",
        model: this.model,
        provider: this.provider,
        lastCompletionKind: undefined,
        lastModelStop: undefined,
        ...(!state.summary && summaryText
          ? { summary: summaryText.replace(/\s+/g, " ").slice(0, 200) }
          : {}),
      };
    });
    if (!continueRun) {
      let legacyBase = previousEventId;
      if (resumedReply) {
        // The reply was already written under the preceding run.
        const events = this.transcript.getEvents();
        const index = events.findIndex((event) => event.id === user.id);
        legacyBase = index > 0 ? events[index - 1].id : undefined;
      }
      this.openJournal(legacyBase);
    }
    // This user projection was already committed inside the prior run.
    if (resumedReply) return undefined;
    return this.appendDurable({
      ...outputUserMessage(user.data, this.sessionId, this.cwd),
      // The durable input precedes session_started. The fold reads the event,
      // not the frame envelope, and needs the admitted run even on the first input.
      runId: this.runId,
      timestamp: user.timestamp,
    });
  }

  private resetTurn(
    continueRun: boolean,
    trigger?: SessionRunTrigger,
    takeProfileResult?: () => Record<string, unknown> | undefined,
  ): void {
    if (!continueRun) {
      this.runTiming = createRunTiming();
      this.runUsage = undefined;
      this.envelope?.open(trigger);
      this.takeProfileResult = takeProfileResult;
    }
    this.textBuffer = "";
    this.draft = undefined;
    this.finalText = "";
    this.replyText = "";
    this.titleReply = "";
    this.pendingToolBlocks = [];
    this.unresolvedTools.clear();
    this.usageAtTurnStart = { ...this.usage };
    this.recordUsage = undefined;
    this.usageReported = false;
    this.usageComplete = true;
    this.cacheReadReported = false;
    this.cacheCreationReported = false;
    this.providerBaseline = { ...this.providerCumulative };
    this.contextAnchorPromptTokens = 0;
    this.lastError = undefined;
    this.outcome = undefined;
  }

  private openJournal(legacyBase?: string): void {
    const journal = new SessionOutputJournal(
      this.manager.getStorageDir(),
      this.sessionId,
      this.runId!,
      legacyBase,
    );
    this.journal = journal;
    this.deltaJournal = new OutputDeltaJournal({
      commit: (batch) => {
        if (this.persistenceFailed) throw new Error("Session output recovery is incomplete");
        this.assertOwner();
        return journal.appendBatch(batch);
      },
      publish: (event) => this.live.publish(event),
      failed: (error) => this.live.failed(error),
    });
  }

  stagedGoalOperation(operationId: string | undefined): GoalReplyClaim | undefined {
    if (!operationId) return;
    const state = this.manager.readSessionState(this.sessionId);
    const claim = state?.externalGoalReply;
    if (
      state?.runId &&
      claim?.phase === "recording" &&
      (claim.runId === state.runId || claim.sourceRunId === state.runId) &&
      claim.operationId === operationId
    )
      return claim;
  }

  stagedGoalReply(questionDigest: string): GoalReplyClaim | undefined {
    const claim = this.recordedGoalReply(questionDigest);
    return claim?.phase === "recording" ? claim : undefined;
  }

  recoverGoalReply(
    claim: GoalReplyClaim,
    input: RecordedExternalRuntimeTurnInput,
    takeProfileResult?: () => Record<string, unknown> | undefined,
  ): { user: StreamEvent; start: Extract<StreamEvent, { type: "session_started" }> } {
    this.assertOwner(false);
    this.runId = claim.runId;
    this.assertOwner();
    const row = this.transcript.getEvents().find((event) => event.id === claim.runId);
    if (
      row?.type !== "message" ||
      row.data.role !== "user" ||
      row.data.clientMessageId !== claim.operationId ||
      row.data.content !== (input.transcriptContent ?? textWithAttachmentReferences(input)) ||
      (row.data.displayText || undefined) !== (input.displayText || undefined)
    )
      throw new Error("Recorded Goal reply does not match its transcript");
    let after = claim.after;
    let through: string | undefined;
    let user: StreamEvent | undefined;
    let start: Extract<StreamEvent, { type: "session_started" }> | undefined;
    while (true) {
      const page = readOutputJournal(this.manager.getStorageDir(), this.sessionId, {
        after,
        through,
      });
      // A repaired prefix stays marked historical. The staged head must still
      // identify the start of this operation in the current journal epoch.
      if (
        page.status !== "ok" ||
        (page.historicalGap && claim.after === undefined) ||
        page.uncommittedTail
      )
        throw new Error("Incomplete Goal reply output");
      through = page.through;
      for (const frame of page.frames) {
        if (frame.runId !== claim.runId) continue;
        const event = frame.event;
        if (
          event?.type === "session_user_message" &&
          event.clientMessageId === claim.operationId &&
          !user
        )
          user = { ...event, outputCursor: frame.cursor };
        else if (event?.type === "session_started" && event.runId === claim.runId && user && !start)
          start = { ...event, outputCursor: frame.cursor };
        else throw new Error("Unexpected output from an unaccepted Goal reply");
      }
      if (page.complete) break;
      if (!page.next || page.next === after) throw new Error("Incomplete Goal reply output");
      after = page.next;
    }
    if (!user || !start) throw new Error("Goal reply input or start is missing from output");
    this.resetTurn(false, start.trigger, takeProfileResult);
    this.envelope?.prepare(start);
    this.submissionId = this.runId;
    this.runClientMessageId = claim.operationId;
    this.runInputDigest = claim.inputDigest;
    this.runClosed = false;
    this.terminalCommitted = false;
    this.awaitingGoalReply = true;
    this.openJournal();
    return { user, start };
  }

  markGoalReplyDelivered(runId: string): void {
    const current = this.manager.readSessionState(this.sessionId);
    if (
      !current?.runId ||
      current.externalGoalReply?.runId !== runId ||
      current.externalGoalReply.phase !== "accepted"
    )
      return;
    this.manager.updateSessionRunState(this.sessionId, current.runId, (state) => {
      const reply = state.externalGoalReply;
      return reply?.runId === runId && reply.phase === "accepted"
        ? { externalGoalReply: { ...reply, phase: "delivered" } }
        : {};
    });
  }

  markGoalReplyAccepted(): void {
    this.awaitingGoalReply = false;
  }

  get isCurrentOutputOwner(): boolean {
    try {
      this.assertOwner(true, true);
      return true;
    } catch {
      return false;
    }
  }

  /** Call immediately before invoking the CLI, after its accounting lease exists. */
  beginUsageSubmission(): void {
    this.assertOwner();
    if (!this.submissionId || !this.runId || this.recordUsage || this.outcome)
      throw new Error("External usage submission is not open");
    const state = this.manager.readSessionState(this.sessionId);
    this.recordUsage = captureExternalRuntimeUsage({
      root: this.manager.getStorageDir(),
      sessionId: this.sessionId,
      runId: this.runId,
      submissionId: this.submissionId,
      provider: this.provider,
      costState: state?.costState,
      currentCostState: () => {
        this.assertOwner();
        return this.manager.readSessionState(this.sessionId)?.costState;
      },
    });
  }

  startEvent(): StreamEvent {
    const createdSessionAt = this.createdAt;
    this.createdAt = undefined;
    return this.appendDurable({
      ...(createdSessionAt !== undefined && { createdSessionAt }),
      type: "session_started",
      sessionId: this.sessionId,
      runId: this.runId,
      ...this.runOrigin,
      promptTokens: 0,
    });
  }

  get outputFailed(): boolean {
    return this.persistenceFailed;
  }
  get outputClientMessageId(): string | undefined {
    return this.runClientMessageId;
  }
  get outputRunId(): string | undefined {
    return this.runId;
  }
  get persistedRunId(): string | undefined {
    return this.manager.readSessionState(this.sessionId)?.runId;
  }

  /** Freeze the completed transcript before another foreground submission can append. */
  memorySnapshot(): Omit<ExternalMemorySnapshot, "kind" | "model"> | undefined {
    this.assertOwner();
    const state = this.manager.readSessionState(this.sessionId);
    if (!state || !this.runClosed || this.persistenceFailed || isEphemeralSessionState(state))
      return undefined;
    const runId = this.runId!;
    const sourceKey = (current: typeof state) =>
      JSON.stringify([
        current.cwd,
        current.workspace,
        current.project,
        current.workspaceProfile,
        current.profileChoice,
        current.costState?.namespace,
        current.costState?.sessionScopeId,
        current.costState?.accountingSessionId,
      ]);
    const capturedSource = sourceKey(state);
    const events = Object.freeze(this.transcript.getEvents());
    return Object.freeze({
      sessionId: this.sessionId,
      runId,
      cwd: this.cwd,
      events,
      assertCurrent: () => {
        this.assertOwner();
        const current = this.manager.readSessionState(this.sessionId);
        if (
          this.runId !== runId ||
          !this.runClosed ||
          !current ||
          sourceKey(current) !== capturedSource ||
          isEphemeralSessionState(current)
        )
          throw new Error("Memory snapshot no longer owns the completed session");
      },
    });
  }

  /** Automatic wakeups continue the last real user intent, including after restart. */
  get operationIntentId(): string | undefined {
    const event = this.transcript.findLastEvent(
      ({ type, data }) =>
        type === "message" &&
        data.role === "user" &&
        data.injected !== true &&
        (data.authority === undefined || data.authority === "user"),
    );
    if (!event) return undefined;
    return typeof event.data.clientMessageId === "string" && event.data.clientMessageId
      ? event.data.clientMessageId
      : event.id;
  }

  get hasOpenRun(): boolean {
    return !!this.runId && !this.runClosed && !this.awaitingGoalReply && this.isCurrentOutputOwner;
  }

  /**
   * The outcome of a run that already committed its terminal and receipt
   * without an output failure. Output arriving after that point belongs to a
   * closed run; failing to record it cannot make the committed run incomplete.
   */
  get settledOutcome(): ExternalRuntimeTurnOutcome | undefined {
    return this.terminalCommitted && this.runClosed && !this.persistenceFailed
      ? this.outcome
      : undefined;
  }

  /**
   * After a committed terminal, whether the journal from that terminal on
   * still verifies. A later failure that left the journal intact (an owner
   * proof, a refused independent event) lost only that event; a damaged tail
   * must still fence the Session.
   */
  outputIntactAfterTerminal(): boolean {
    let after = this.settledOutcome ? this.terminalCursor : undefined;
    if (!after) return false;
    try {
      for (let pages = 0; pages < 64; pages++) {
        const page = readOutputJournal(this.manager.getStorageDir(), this.sessionId, { after });
        if (page.status !== "ok" || page.uncommittedTail) return false;
        if (page.complete) return true;
        if (!page.next || page.next === after) return false;
        after = page.next;
      }
    } catch {
      /* An unreadable journal is not intact. */
    }
    return false;
  }

  /** Sticky even when a CLI adapter catches its consumer's callback exception. */
  failOutput(error?: unknown): ExternalRuntimeTurnOutcome {
    this.persistenceFailed = true;
    this.runClosed = true;
    this.outcome = {
      ok: false,
      reason: "model_error",
      streamed: true,
      text: outputFailureMessage(error),
    };
    try {
      // The journal may already have persisted its sticky barrier before its
      // exception reached us. Its actual owner must still publish failed status.
      this.assertOwner(true, true);
      this.manager.updateSessionState(
        this.sessionId,
        {
          status: "model_error",
          outputRecoveryIncomplete: true,
        },
        this.runId,
      );
    } catch {
      /* A stale owner or unavailable disk cannot weaken the live fence. */
    }
    return this.outcome;
  }

  private assertOwner(requireRun = true, allowIncomplete = false): void {
    if (!this.manager.isSessionGenerationCurrent(this.sessionId))
      throw new Error("Session output owner was closed");
    const directory = lstatSync(join(this.manager.getStorageDir(), this.sessionId));
    const state = this.manager.readSessionState(this.sessionId);
    if (
      directory.isSymbolicLink() ||
      directory.dev !== this.directoryIdentity.dev ||
      directory.ino !== this.directoryIdentity.ino ||
      !state ||
      state.sessionId !== this.sessionId ||
      state.startedAt !== this.startedAt ||
      (this.accountingSessionId !== undefined &&
        state.costState?.accountingSessionId !== this.accountingSessionId) ||
      (requireRun && (!this.runId || state.runId !== this.runId))
    )
      throw new Error("Session output owner was superseded or deleted");
    if (state.outputRecoveryIncomplete && !allowIncomplete)
      throw new Error("Session output recovery is incomplete");
  }

  /**
   * Where live deltas and timer checkpoints go. A timer flush that fails
   * reports through `failed`, the same fence as a synchronous append error.
   */
  setLiveOutput(live: { publish(event: StreamEvent): void; failed(error: unknown): void }): void {
    this.live = live;
  }

  /**
   * Make streamed text durable now (lifecycle fences); publishes a checkpoint.
   * A failed commit reports through the live failure fence, as a timer would.
   */
  flushDeltas(): void {
    // After a failure the pending text is never committed; the fence stands.
    if (!this.deltaJournal?.hasPending || this.persistenceFailed) return;
    try {
      this.deltaJournal.flush();
    } catch (error) {
      this.live.failed(error);
    }
  }

  private appendDurable(event: StreamEvent): StreamEvent {
    if (isStreamDelta(event)) throw new Error("A streamed delta has no durable cursor");
    return this.appendOutput(event)!;
  }

  private appendOutput(event: StreamEvent): StreamEvent | undefined {
    if (!isStreamDelta(event)) this.assertOwner();
    if (this.persistenceFailed || !this.journal || !this.deltaJournal)
      throw new Error("Session output recovery is incomplete");
    if (this.transcript.flushFailed()) throw new Error("Transcript persistence is incomplete");
    event = this.runTiming?.prepareEvent(event) ?? event;
    if (event.type === "session_started") event = { ...event, runId: this.runId };
    event = this.envelope?.prepare(event) ?? event;
    if (isStreamDelta(event)) {
      this.deltaJournal.push(event);
      return undefined;
    }
    return { ...event, outputCursor: this.deltaJournal.commitWith(event) };
  }

  /** One terminal for the whole logical submission, including Goal continuations. */
  completeRun(
    reason: TerminalReason,
    completionKind?: TurnCompletionKind,
    /** A limit interrupted the provider mid-answer: its text so far is no final reply. */
    cutOff = false,
  ): StreamEvent | undefined {
    if (this.runClosed) return undefined;
    this.assertOwner();
    const kind = reason === "completed" ? completionKind : undefined;
    this.manager.updateSessionState(
      this.sessionId,
      {
        status: reason,
        lastCompletionKind: kind,
        // This cursor freezes a closed provider boundary, including a parked
        // Goal. Goal achievement remains separate in the canonical lifecycle.
        ...(reason === "completed" && this.boundaryId
          ? { completedSnapshotVersion: 1, completedThroughEventId: this.boundaryId }
          : {}),
      },
      this.runId,
    );
    const event = this.appendDurable({
      type: "turn_complete",
      reason,
      ...(cutOff ? {} : this.completedText(reason)),
      ...(kind ? { completionKind: kind } : {}),
      ...(this.runUsage ? { usage: this.runUsage } : {}),
    });
    this.outcome = {
      ...this.outcome,
      ok: reason === "completed",
      reason,
      ...(kind ? { completionKind: kind } : {}),
      streamed: true,
    };
    this.terminalCursor = event.outputCursor;
    this.commitTerminal();
    return event;
  }

  private commitTerminal(): void {
    const turnId = this.runId!;
    const outcome = this.outcome!;
    const operationId = this.runClientMessageId;
    const text = outcome.text;
    const profileResult = this.takeProfileResult?.();
    this.takeProfileResult = undefined;
    const payload = { ...(text ? { text } : {}), ...(profileResult ? { profileResult } : {}) };
    const outputReferenced =
      !!operationId &&
      ((text?.length ?? 0) > MAX_RECEIPT_PAYLOAD_BYTES ||
        Buffer.byteLength(JSON.stringify(payload)) > MAX_RECEIPT_PAYLOAD_BYTES);
    const referencedProfile =
      profileResult && Buffer.byteLength(JSON.stringify(profileResult)) <= MAX_RECEIPT_PAYLOAD_BYTES
        ? { profileResult }
        : {};
    const data = {
      version: 1,
      turnId,
      reason: outcome.reason,
      ...(outcome.completionKind ? { completionKind: outcome.completionKind } : {}),
      ...(operationId
        ? {
            operationId,
            ...(this.runInputDigest ? { inputDigest: this.runInputDigest } : {}),
            ...(outputReferenced
              ? { outputReferenced: true, ...structuredClone(referencedProfile) }
              : structuredClone(payload)),
          }
        : {}),
    };
    this.transcript.append("external_run_result", data);
    this.transcript.sync();
    if (this.transcript.flushFailed())
      throw new Error("External runtime receipt could not be saved");
    this.rememberReceipt(data);
    this.runClosed = true;
    this.terminalCommitted = true;

    if (operationId) {
      const receipt: ExternalRuntimeReceipt = {
        operationId,
        sessionId: this.sessionId,
        turnId,
        ...(outputReferenced ? { outputReferenced: true } : {}),
      };
      const { text: _text, ...terminal } = outcome;
      this.outcome = { ...terminal, ...(outputReferenced ? referencedProfile : payload), receipt };
    } else if (profileResult) {
      this.outcome = { ...outcome, profileResult };
    }
  }

  onEvent(event: StreamEvent, providerTerminalOnly = false): StreamEvent | undefined {
    if (!this.runId && event.type === "session_started") return event;
    // A run past its terminal publishes nothing more, so a late provider event
    // needs no owner proof and must not fence the already committed run.
    if (this.outcome || this.runClosed) {
      if (!isStreamDelta(event))
        dlog("external-runtime", "output.late_event_dropped", {
          sessionId: this.sessionId,
          type: event.type,
          ...(this.persistenceFailed ? { outputFailed: true } : {}),
        });
      return undefined;
    }
    // The durable owner proof runs for every durable event and the first delta
    // of each pending run; later deltas rely on the in-memory generation fence
    // until their merged run is committed (at most one flush interval later).
    if (!isStreamDelta(event) || !this.deltaJournal?.hasPending) this.assertOwner();
    else if (!this.manager.isSessionGenerationCurrent(this.sessionId))
      throw new Error("Session output owner was closed");
    if (this.persistenceFailed) throw new Error("Session output recovery is incomplete");
    if (this.titleRun && !("agentId" in event && event.agentId)) {
      if (event.type === "tool_use_start" || event.type === "tool_result") this.titleReply = "";
      if (event.type === "text_delta" && this.titleReply.length < 2000)
        this.titleReply = (this.titleReply + event.text).slice(0, 2000);
      if (event.type === "turn_complete" && !this.titleReply && event.text)
        this.titleReply = event.text.slice(0, 2000);
    }
    switch (event.type) {
      case "assistant_message": {
        const id = event.itemSource?.itemId;
        if (!this.draft || this.draft.id !== id || event.agentId) break;
        const { content } = event.message;
        const text =
          typeof content === "string"
            ? content
            : content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join("");
        const length = this.draft.length;
        // A Codex correction is the complete current item, following any previous prose.
        const replace = (buffer: string) => buffer.slice(0, buffer.length - length) + text;
        this.textBuffer = replace(this.textBuffer);
        this.finalText = replace(this.finalText);
        this.replyText = replace(this.replyText);
        if (this.titleRun) this.titleReply = this.replyText.slice(0, 2000);
        this.draft = undefined;
        break;
      }
      case "text_delta": {
        const id = event.itemSource?.itemId;
        if (!id) this.draft = undefined;
        else if (this.draft?.id === id) this.draft.length += event.text.length;
        else this.draft = { id, length: event.text.length };
        // Assistant prose after a tool call closes that call's block, so settle
        // any held tool_use first to keep transcript order faithful.
        this.commitAllDeferredToolUses();
        this.flushToolUseMessage();
        this.textBuffer += event.text;
        this.finalText += event.text;
        this.replyText += event.text;
        break;
      }
      case "tool_use_start": {
        this.draft = undefined;
        this.flushAssistantText();
        this.replyText = "";
        // Do NOT write the transcript record yet. Both external runtimes open a
        // tool before its arguments are known (codex reports `query: ""` on
        // item/started; claude-code opens with `{}` and streams the input as a
        // later tool_use_args_delta). The transcript is append-only, so a record
        // written now cannot be corrected — persisting it here is what produced
        // unauditable `webSearch {"query": ""}` / `Bash {}` history. Hold the
        // opening args and commit once they settle.
        const block: ContentBlock = {
          type: "tool_use",
          id: event.toolCall.id,
          name: event.toolCall.toolName,
          input: event.toolCall.args,
        };
        this.pendingToolBlocks.push(block);
        this.deferredToolUses.set(event.toolCall.id, {
          toolName: event.toolCall.toolName,
          args: event.toolCall.args,
          block,
        });
        this.unresolvedTools.set(event.toolCall.id, {
          toolName: event.toolCall.toolName,
          question: event.toolCall.presentation === "question",
        });
        break;
      }
      case "tool_use_args_delta": {
        // The runtime now knows the real input. Overwrite the held args and the
        // assistant block that a resumed turn replays back to the model.
        const deferred = this.deferredToolUses.get(event.toolCallId);
        if (deferred) {
          deferred.args = event.args;
          deferred.block.input = event.args;
        }
        break;
      }
      case "tool_result":
        this.draft = undefined;
        this.replyText = "";
        this.commitDeferredToolUse(event.result.id);
        this.flushToolUseMessage();
        if (event.result.question) {
          this.appendQuestionResult(event.result);
        } else {
          this.transcript.appendToolResult(
            event.result.id,
            event.result.toolName,
            event.result.result,
            event.result.error,
            event.result.contentBlocks,
          );
        }
        break;
      case "usage_update": {
        event = { ...event, cacheUsageVersion: 1 };
        const safeCount = (value: number | undefined) =>
          value !== undefined && Number.isSafeInteger(value) && value >= 0;
        this.usageReported = true;
        // Claude's result is a per-submission aggregate. Codex needs both
        // cumulative counters and its last output to exclude resumed history.
        // Missing totals yield only a lower bound, never a complete receipt.
        this.usageComplete &&=
          safeCount(event.singleTurnPromptTokens) &&
          safeCount(event.completionTokens) &&
          (this.usageAccounting === "turn" ||
            (this.usageAccounting === "cumulative" &&
              safeCount(event.cumulativePromptTokens) &&
              safeCount(event.cumulativeCompletionTokens)));
        this.cacheReadReported ||= safeCount(event.singleTurnCacheReadTokens);
        this.cacheCreationReported ||= safeCount(event.singleTurnCacheCreationTokens);
        // Provider totals belong to its thread, not Session aggregate accounting
        // (which can include another producer or auxiliary requests). A cold
        // resume's first total-last establishes only that provider's old history.
        const count = (value: number | undefined) =>
          value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;
        const update = (key: keyof UsageSnapshot, last?: number, total?: number, turn?: number) => {
          last = count(last);
          total = count(total);
          turn = count(turn);
          let own: number;
          if (turn !== undefined) {
            own = this.usageAtTurnStart[key] + turn;
          } else if (total !== undefined) {
            const first = this.usage[key] === this.usageAtTurnStart[key];
            if (
              first &&
              this.providerBaseline[key] !== undefined &&
              total < this.providerBaseline[key]!
            ) {
              this.providerBaseline[key] = 0;
              this.providerCumulative[key] = 0;
            }
            this.providerBaseline[key] ??= Math.max(0, total - (last ?? 0));
            own = this.usageAtTurnStart[key] + Math.max(0, total - this.providerBaseline[key]!);
          } else {
            own = this.usage[key] + (last ?? 0);
          }
          this.usage[key] = Math.max(this.usage[key], own);
          if (total !== undefined)
            this.providerCumulative[key] = Math.max(this.providerCumulative[key] ?? 0, total);
        };
        update(
          "promptTokens",
          event.promptTokens,
          event.cumulativePromptTokens,
          event.singleTurnPromptTokens,
        );
        update(
          "completionTokens",
          event.completionTokens,
          event.cumulativeCompletionTokens,
          // A partial provider notification with a per-turn prompt snapshot
          // also has only a completion snapshot, not a new request identity.
          event.cumulativeCompletionTokens === undefined &&
            event.singleTurnPromptTokens !== undefined
            ? event.completionTokens
            : undefined,
        );
        update(
          "cacheReadTokens",
          event.cacheReadTokens,
          event.cumulativeCacheReadTokens,
          event.singleTurnCacheReadTokens,
        );
        update(
          "cacheCreationTokens",
          event.cacheCreationTokens,
          event.cumulativeCacheCreationTokens,
          event.singleTurnCacheCreationTokens,
        );
        this.contextAnchorPromptTokens = event.promptTokens;
        break;
      }
      case "error":
        this.lastError = event.error;
        this.transcript.appendError(event.error, { source: "external-runtime" });
        break;
      case "turn_complete":
        // A run that started background work which will wake the Session parks for it.
        if (
          !providerTerminalOnly &&
          event.reason === "completed" &&
          !event.completionKind &&
          this.envelope?.yieldsToBackground()
        )
          event = { ...event, completionKind: "background_wait" };
        this.finish(event.reason, !providerTerminalOnly, event.completionKind);
        break;
    }
    if (event.type === "turn_complete" && providerTerminalOnly) return undefined;
    if (event.type === "turn_complete")
      event = {
        ...event,
        ...this.completedText(event.reason),
        ...(this.runUsage ? { usage: this.runUsage } : {}),
      };
    if (event.type === "usage_update") {
      const state = this.manager.readSessionState(this.sessionId);
      const cache = normalizeCumulativeUsageCounters(state, state?.tokenUsage);
      const prompt = Math.max(0, this.usage.promptTokens - this.usageAtTurnStart.promptTokens);
      const read = Math.max(0, this.usage.cacheReadTokens - this.usageAtTurnStart.cacheReadTokens);
      const creation = Math.max(
        0,
        this.usage.cacheCreationTokens - this.usageAtTurnStart.cacheCreationTokens,
      );
      event = {
        ...event,
        cacheUsageVersion: 1,
        singleTurnPromptTokens: prompt,
        singleTurnCacheReadTokens: read,
        singleTurnCacheCreationTokens: creation,
        cumulativePromptTokens: cache.cumulativePromptTokens + prompt,
        cumulativeCacheReadTokens: cache.cumulativeCacheReadTokens + read,
        cumulativeCacheCreationTokens: cache.cumulativeCacheCreationTokens + creation,
      };
    }
    const published = this.appendOutput(event);
    if (event.type === "tool_result" && published) this.unresolvedTools.delete(event.result.id);
    if (event.type === "turn_complete") {
      this.terminalCursor = published?.outputCursor;
      this.commitTerminal();
    }
    return published;
  }

  finishIfMissing(): ExternalRuntimeTurnOutcome {
    if (!this.outcome)
      this.onEvent({
        type: "turn_complete",
        reason: "replay_incomplete",
      });
    return this.outcome!;
  }

  /**
   * The run's final answer, as native core puts it on `turn_complete.text`,
   * bounded: the answer was already streamed (and journaled) as deltas, and a
   * terminal larger than a Session's live snapshot would evict all of it.
   */
  private completedText(reason: TerminalReason): { text?: string; textTruncated?: true } {
    if (reason !== "completed" || this.lastError || !this.replyText.trim()) return {};
    return boundedTerminalText(this.replyText);
  }

  firstAnswer(runId: string) {
    return this.titleRun === runId &&
      this.runId === runId &&
      this.runClosed &&
      !this.lastError &&
      !this.persistenceFailed
      ? this.titleReply
      : undefined;
  }

  /** Whether this turn already received (or synthesized) its terminal boundary. */
  get isTurnFinished(): boolean {
    return this.outcome !== undefined;
  }

  /** Provider usage for this turn, also available before its terminal event. */
  get turnTokensUsed(): number {
    return (
      Math.max(0, this.usage.promptTokens - this.usageAtTurnStart.promptTokens) +
      Math.max(0, this.usage.completionTokens - this.usageAtTurnStart.completionTokens)
    );
  }

  private flushAssistantText(): void {
    if (!this.textBuffer) return;
    this.transcript.appendMessage("assistant", this.textBuffer);
    this.textBuffer = "";
  }

  private flushToolUseMessage(): void {
    if (this.pendingToolBlocks.length === 0) return;
    this.transcript.appendMessage("assistant", this.pendingToolBlocks);
    this.pendingToolBlocks = [];
  }

  /**
   * Write one held tool_use record with its settled arguments. Idempotent, so a
   * tool that both streams args and resolves is recorded exactly once.
   */
  private commitDeferredToolUse(toolCallId: string): void {
    const deferred = this.deferredToolUses.get(toolCallId);
    if (!deferred) return;
    this.deferredToolUses.delete(toolCallId);
    this.transcript.appendToolUse(deferred.toolName, toolCallId, deferred.args);
  }

  /**
   * Commit every still-held tool call, in open order. A turn can end while a
   * tool is unresolved (interrupt, crash, a runtime that never reports a
   * result); those calls must still appear in history rather than vanish.
   */
  private commitAllDeferredToolUses(): void {
    for (const toolCallId of [...this.deferredToolUses.keys()]) {
      this.commitDeferredToolUse(toolCallId);
    }
  }

  private appendQuestionResult({
    id,
    toolName,
    result,
    error,
    contentBlocks,
    question,
  }: ToolResult) {
    this.transcript.append("tool_result", {
      toolCallId: id,
      toolName,
      result,
      error,
      ...(contentBlocks?.length ? { contentBlocks } : {}),
      question,
    });
  }

  private finish(
    reason: TerminalReason,
    terminalRun: boolean,
    completionKind?: TurnCompletionKind,
  ): void {
    if (this.outcome) return;
    const kind = reason === "completed" ? completionKind : undefined;
    this.flushAssistantText();
    // Before the synthetic results below: a tool_use record must precede its
    // tool_result in the transcript.
    this.commitAllDeferredToolUses();
    this.flushToolUseMessage();
    for (const [toolCallId, { toolName, question }] of this.unresolvedTools) {
      if (question) {
        const result: ToolResult = {
          id: toolCallId,
          toolName,
          presentation: "question",
          question: { status: "cancelled" },
        };
        this.appendQuestionResult(result);
        const event = this.appendDurable({ type: "tool_result", result });
        this.unresolvedTools.delete(toolCallId);
        this.live.publish(event);
        continue;
      }
      // Close the provider's tool round for replay without claiming the
      // underlying operation actually returned a result.
      this.transcript.append("tool_result", {
        toolCallId,
        toolName,
        interrupted: true,
        error: "External runtime turn ended before this tool returned a result.",
      });
    }
    this.unresolvedTools.clear();
    const boundary = this.transcript.appendTurnBoundary();
    this.transcript.sync();
    this.boundaryId = boundary.id;
    const promptTokens = this.usage.promptTokens;
    const completionTokens = this.usage.completionTokens;
    const turnPromptTokens = Math.max(0, promptTokens - this.usageAtTurnStart.promptTokens);
    const turnCompletionTokens = Math.max(
      0,
      completionTokens - this.usageAtTurnStart.completionTokens,
    );
    const turnCacheReadTokens = Math.max(
      0,
      this.usage.cacheReadTokens - this.usageAtTurnStart.cacheReadTokens,
    );
    const turnCacheCreationTokens = Math.max(
      0,
      this.usage.cacheCreationTokens - this.usageAtTurnStart.cacheCreationTokens,
    );
    const usage: TokenUsage = {
      promptTokens: turnPromptTokens,
      completionTokens: turnCompletionTokens,
      totalTokens: turnPromptTokens + turnCompletionTokens,
      ...(this.cacheReadReported ? { cacheReadTokens: turnCacheReadTokens } : {}),
      ...(this.cacheCreationReported ? { cacheCreationTokens: turnCacheCreationTokens } : {}),
    };
    if (this.usageReported) {
      const run = { ...this.runUsage } as Partial<TokenUsage>;
      for (const key of Object.keys(usage) as (keyof TokenUsage)[])
        run[key] = (run[key] ?? 0) + (usage[key] ?? 0);
      this.runUsage = run as TokenUsage;
    }
    // The immutable receipt is written once, after normalization, before the
    // Session's resettable display counters advance. Never import those counters.
    this.recordUsage?.(
      this.usageReported &&
        this.usageComplete &&
        Object.values(usage).every((value) => Number.isSafeInteger(value) && value >= 0)
        ? usage
        : undefined,
      reason,
    );
    this.manager.updateSessionRunState(this.sessionId, this.runId!, (state) => {
      const cache = normalizeCumulativeUsageCounters(state, state.tokenUsage);
      return {
        status: terminalRun ? reason : "active",
        ...(terminalRun && kind ? { lastCompletionKind: kind } : {}),
        turnCount: (state.turnCount ?? 0) + 1,
        tokenUsage: {
          promptTokens: state.tokenUsage.promptTokens + turnPromptTokens,
          completionTokens: state.tokenUsage.completionTokens + turnCompletionTokens,
          totalTokens: state.tokenUsage.totalTokens + turnPromptTokens + turnCompletionTokens,
          cacheReadTokens: (state.tokenUsage.cacheReadTokens ?? 0) + turnCacheReadTokens,
          cacheCreationTokens:
            (state.tokenUsage.cacheCreationTokens ?? 0) + turnCacheCreationTokens,
        },
        cacheUsageVersion: 1,
        cumulativePromptTokens: cache.cumulativePromptTokens + turnPromptTokens,
        cumulativeCacheReadTokens: cache.cumulativeCacheReadTokens + turnCacheReadTokens,
        cumulativeCacheCreationTokens:
          cache.cumulativeCacheCreationTokens + turnCacheCreationTokens,
        ...(this.contextAnchorPromptTokens > 0
          ? {
              contextUsageAnchor: {
                promptTokens: this.contextAnchorPromptTokens,
                messageCount: this.transcript.toMessages().length,
                recordedAt: Date.now(),
                provider: this.provider,
                model: this.model,
              },
            }
          : {}),
        ...(terminalRun && reason === "completed"
          ? { completedSnapshotVersion: 1, completedThroughEventId: boundary.id }
          : {}),
      };
    });
    this.outcome = {
      ok: reason === "completed",
      reason,
      ...(terminalRun && kind ? { completionKind: kind } : {}),
      streamed: true,
      ...(this.lastError
        ? { text: this.lastError }
        : this.finalText && (reason === "completed" || !this.failureTextIsErrorOnly)
          ? { text: this.finalText }
          : {}),
    };
  }
}

export { ColdSessionOutput, externalRecoverySessionIdentity } from "./external-runtime-cold-session.js";

export {
  readExternalRuntimeBinding,
  writeExternalRuntimeBinding,
  removeExternalRuntimeBinding,
  type ExternalRuntimeBinding,
} from "./external-runtime-binding.js";

/** Persist and publish provider events through the recorder owned by this run. */

export { bindExternalRuntimeOutput } from "./external-runtime-output.js";
