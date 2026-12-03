import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  SessionManager,
  Transcript,
  sessionsRoot,
  type ContentBlock,
  type SessionProjectBinding,
  type StreamEvent,
  type TerminalReason,
  type TokenUsage,
  type TurnCompletionKind,
} from "@cjhyy/code-shell-core";
import {
  SessionOutputJournal,
  SessionOutputPublisher,
  OUTPUT_SESSION_REPLACED,
  OutputDeltaJournal,
  isStreamDelta,
  outputUserMessage,
  createRunTiming,
  normalizeCumulativeUsageCounters,
  isEphemeralSessionState,
  sanitizeContent,
} from "@cjhyy/code-shell-core/internal";
import type { ExternalMemorySnapshot } from "./external-runtime-memory.js";
import { captureExternalRuntimeUsage } from "./external-runtime-usage.js";
import {
  announcesUserMessage,
  type ExternalRunEnvelope,
  type SessionRunTrigger,
} from "./external-runtime-run-envelope.js";
import {
  textWithAttachmentReferences,
  type ExternalRuntimeKind,
  type ExternalRuntimeTurnInput,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";

type RecordedExternalRuntimeTurnInput = ExternalRuntimeTurnInput & {
  /** Main-owned display projection, without copying image bytes into the journal. */
  transcriptContent?: string;
};

const BINDING_FILE = "external-runtime.json";
const MAX_BINDING_BYTES = 64 * 1024;

function canonicalCwd(path: string): string {
  try {
    return resolve(realpathSync(path));
  } catch {
    return resolve(path);
  }
}

export interface ExternalRuntimeBinding {
  version: 1;
  kind: ExternalRuntimeKind;
  model?: string;
  cwd: string;
  runtimeSessionId: string;
  updatedAt: number;
}

function bindingPath(sessionId: string): string {
  if (
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    sessionId.length > 128 ||
    sessionId === "." ||
    sessionId === ".." ||
    sessionId.includes("..") ||
    !/^[A-Za-z0-9._-]+$/.test(sessionId)
  ) {
    throw new Error("invalid external session id");
  }
  const root = sessionsRoot();
  const rootInfo = lstatSync(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error("invalid sessions root");
  }
  const rootReal = realpathSync(root);
  const sessionDir = join(root, sessionId);
  const sessionInfo = lstatSync(sessionDir);
  if (sessionInfo.isSymbolicLink() || !sessionInfo.isDirectory()) {
    throw new Error("invalid external session directory");
  }
  const sessionReal = realpathSync(sessionDir);
  const rel = relative(rootReal, sessionReal);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("external session directory escapes sessions root");
  }
  const target = join(sessionDir, BINDING_FILE);
  if (existsSync(target)) {
    const fileInfo = lstatSync(target);
    if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
      throw new Error("invalid external runtime binding file");
    }
  }
  return target;
}

function readBindingFile(path: string): string {
  const fd = openSync(path, "r");
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_BINDING_BYTES) throw new Error("binding is too large");
    const buffer = Buffer.allocUnsafe(MAX_BINDING_BYTES + 1);
    let total = 0;
    while (total < buffer.byteLength) {
      const count = readSync(fd, buffer, total, buffer.byteLength - total, total);
      if (count === 0) break;
      total += count;
    }
    if (total > MAX_BINDING_BYTES) throw new Error("binding is too large");
    return buffer.subarray(0, total).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function parseBinding(value: unknown): ExternalRuntimeBinding | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    raw.version !== 1 ||
    (raw.kind !== "codex" && raw.kind !== "claude-code") ||
    typeof raw.cwd !== "string" ||
    !raw.cwd ||
    raw.cwd.length > 32_768 ||
    raw.cwd.includes("\0") ||
    typeof raw.runtimeSessionId !== "string" ||
    !raw.runtimeSessionId ||
    raw.runtimeSessionId.length > 4_096 ||
    raw.runtimeSessionId.includes("\0") ||
    (raw.model !== undefined &&
      (typeof raw.model !== "string" || raw.model.length > 1_024 || raw.model.includes("\0"))) ||
    typeof raw.updatedAt !== "number" ||
    !Number.isFinite(raw.updatedAt) ||
    raw.updatedAt < 0
  ) {
    return undefined;
  }
  return {
    version: 1,
    kind: raw.kind,
    cwd: raw.cwd,
    runtimeSessionId: raw.runtimeSessionId,
    updatedAt: raw.updatedAt,
    ...(typeof raw.model === "string" ? { model: raw.model } : {}),
  };
}

const MAX_CACHED_BINDINGS = 256;
/** Parsed bindings keyed by sessions root and id, valid while the file keeps its stamp. */
const bindingCache = new Map<
  string,
  { stamp: string; value: ExternalRuntimeBinding | undefined }
>();
function bindingStamp(path: string): string | undefined {
  try {
    const at = lstatSync(path, { bigint: true });
    if (at.isSymbolicLink() || !at.isFile()) return undefined;
    return `${at.dev}:${at.ino}:${at.size}:${at.mtimeNs}:${at.ctimeNs}`;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    return undefined;
  }
}

export function readExternalRuntimeBinding(sessionId: string): ExternalRuntimeBinding | undefined {
  try {
    const path = bindingPath(sessionId);
    const stamp = bindingStamp(path);
    const cached = bindingCache.get(path);
    if (cached && cached.stamp === stamp) return cached.value && { ...cached.value };
    const value =
      stamp === "absent" ? undefined : parseBinding(JSON.parse(readBindingFile(path)) as unknown);
    if (stamp !== undefined) {
      bindingCache.delete(path);
      bindingCache.set(path, { stamp, value });
      if (bindingCache.size > MAX_CACHED_BINDINGS)
        bindingCache.delete(bindingCache.keys().next().value!);
    }
    return value && { ...value };
  } catch {
    return undefined;
  }
}

export function writeExternalRuntimeBinding(
  sessionId: string,
  binding: Omit<ExternalRuntimeBinding, "version" | "updatedAt">,
): void {
  const target = bindingPath(sessionId);
  const validated = parseBinding({ version: 1, ...binding, updatedAt: Date.now() });
  if (!validated) throw new Error("invalid external runtime binding");
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(validated, null, 2), {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function removeExternalRuntimeBinding(sessionId: string, strict = false): void {
  try {
    rmSync(bindingPath(sessionId), { force: true });
  } catch {
    if (strict) throw new Error("Could not clear the external conversation binding");
    // Deletion of the canonical Session still proceeds; this sidecar is best effort.
  }
}

interface UsageSnapshot {
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface ExternalRuntimeTurnOutcome {
  ok: boolean;
  reason: TerminalReason;
  completionKind?: TurnCompletionKind;
  text?: string;
  /** The terminal/error events were already delivered to the shared stream. */
  streamed: true;
  /** What the run's tool preset reported (Pet manager results). */
  profileResult?: Record<string, unknown>;
}

/** UTF-16 units of a final answer an external run's `turn_complete.text` carries. */
export const EXTERNAL_TERMINAL_TEXT_MAX = 32 * 1024;

function boundedTerminalText(text: string): string {
  if (text.length <= EXTERNAL_TERMINAL_TEXT_MAX) return text;
  let end = EXTERNAL_TERMINAL_TEXT_MAX;
  // Never end on half a surrogate pair.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/**
 * Persists an externally-driven turn into the same transcript/state files the
 * native Engine owns, so replay, switching backends and app restart all see one
 * canonical conversation instead of a renderer-only shadow.
 */
export class ExternalRuntimeSessionRecorder {
  private readonly manager = new SessionManager();
  private readonly independentOutput = new SessionOutputPublisher(
    () => this.manager.getStorageDir(),
    "host",
  );
  private readonly transcript;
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
  private cacheReadReported = false;
  private cacheCreationReported = false;
  /** The native run envelope (trigger, run identity, outcome) on this Session's output. */
  envelope: ExternalRunEnvelope | undefined;
  /** The run this submission's `runId` replaced, and the submission's own id (`session_started`). */
  private runOrigin: { previousRunId?: string; clientMessageId?: string } = {};
  private runClosed = true;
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
  private finalText = "";
  /** The text after the last tool call: the run's final answer (`turn_complete.text`). */
  private replyText = "";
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
  private readonly unresolvedTools = new Map<string, string>();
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

  constructor(
    private readonly sessionId: string,
    cwd: string,
    private readonly model: string,
    private readonly provider: ExternalRuntimeKind,
    projectBinding?: SessionProjectBinding,
    sessionKind = "work",
  ) {
    const bundle = this.manager.exists(sessionId)
      ? this.manager.resume(sessionId)
      : this.manager.create(cwd, model, provider, sessionId, null, "desktop", sessionKind);
    if (canonicalCwd(bundle.state.cwd) !== canonicalCwd(cwd)) {
      throw new Error(`external runtime session project mismatch: ${sessionId}`);
    }
    const persistedProject = bundle.state.project;
    if (persistedProject && !projectBinding) {
      throw new Error(`external runtime session project authority is unavailable: ${sessionId}`);
    }
    if (
      persistedProject &&
      projectBinding &&
      (persistedProject.projectId !== projectBinding.projectId ||
        persistedProject.mainRootId !== projectBinding.mainRootId)
    ) {
      throw new Error(`external runtime session project binding mismatch: ${sessionId}`);
    }
    // External runtimes bypass agent/run, so Desktop must persist the same
    // stable project identity that the native Engine writes on cold start.
    // The resolver is main-owned and exact-root-only; this also safely upgrades
    // older cwd-only external sessions without trusting model/renderer input.
    if (!persistedProject && projectBinding) {
      // The main root already matched above. This is an identity upgrade, not
      // a root migration: preserve any worktree the Session has selected.
      this.manager.updateSessionState(sessionId, { project: { ...projectBinding } });
    }
    this.transcript = bundle.transcript;
    this.cwd = bundle.state.cwd;
    this.startedAt = bundle.state.startedAt;
    const accountingSessionId = bundle.state.costState?.accountingSessionId;
    this.accountingSessionId =
      typeof accountingSessionId === "string" ? accountingSessionId : undefined;
    this.manager.registerSessionGeneration(sessionId);
    const directory = lstatSync(join(this.manager.getStorageDir(), sessionId));
    this.directoryIdentity = { dev: directory.dev, ino: directory.ino };
    const sameModel = bundle.state.model === model && bundle.state.provider === provider;
    if (!sameModel) {
      this.manager.updateSessionState(this.sessionId, {
        model,
        provider,
        tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      });
    }
    // A session that once ran on the Engine keeps that model connection. Left
    // behind, it lets core reopen this external session on the old native
    // model and overwrite the runtime it now belongs to.
    if (bundle.state.modelConnectionId !== undefined) {
      this.manager.updateSessionState(this.sessionId, { modelConnectionId: undefined });
    }
  }

  assertNewSubmission(input: RecordedExternalRuntimeTurnInput): void {
    if (input.clientMessageId && this.transcript.hasClientMessageId(input.clientMessageId))
      throw new Error(
        "External submission clientMessageId was already recorded; refusing to repeat it",
      );
  }

  recordGoalReply(text: string, clientMessageId: string = randomUUID()): StreamEvent {
    this.assertOwner();
    const user = this.transcript.appendMessage("user", text, {
      clientMessageId,
      displayText: text,
    });
    this.transcript.sync();
    return this.appendDurable({
      ...outputUserMessage(user.data, this.sessionId, this.cwd),
      timestamp: user.timestamp,
    });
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
    continueRun = false,
    trigger?: SessionRunTrigger,
  ): StreamEvent {
    this.assertNewSubmission(input);
    this.assertOwner(continueRun);
    if (this.persistenceFailed) throw new Error("Session output recovery is incomplete");
    if (!continueRun) {
      this.runTiming = createRunTiming();
      this.envelope?.open(trigger);
    }
    this.textBuffer = "";
    this.finalText = "";
    this.replyText = "";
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
    const persistedText = input.transcriptContent ?? textWithAttachmentReferences(input);
    const user = this.transcript.appendMessage("user", persistedText, {
      ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
      ...(input.displayText ? { displayText: input.displayText } : {}),
      ...(input.injected === true ? { injected: true } : {}),
    });
    this.submissionId = user.id;
    if (!continueRun) {
      const state = this.manager.readSessionState(this.sessionId);
      if (!state) throw new Error("Session no longer exists");
      this.runOrigin = {
        ...(state.runId ? { previousRunId: state.runId } : {}),
        // Only an announced message has a bubble its run can be folded under.
        ...(input.clientMessageId && announcesUserMessage(input)
          ? { clientMessageId: input.clientMessageId }
          : {}),
      };
      this.runId = user.id;
      this.runClosed = false;
      this.manager.startSessionRun(state, user.id, input.clientMessageId);
    }
    // A failed user write must stop the physical CLI request, even though the
    // ordinary Transcript append API deliberately reports failures as sticky state.
    this.transcript.sync();
    this.manager.updateSessionRunState(this.sessionId, this.runId!, (state) => ({
      status: "active",
      model: this.model,
      provider: this.provider,
      lastCompletionKind: undefined,
      lastModelStop: undefined,
      ...(!state.summary && input.text.trim()
        ? { summary: input.text.trim().replace(/\s+/g, " ").slice(0, 200) }
        : {}),
    }));
    if (!continueRun) {
      const events = this.transcript.getEvents();
      const index = events.findIndex((event) => event.id === user.id);
      this.journal = new SessionOutputJournal(
        this.manager.getStorageDir(),
        this.sessionId,
        this.runId!,
        index > 0 ? events[index - 1].id : undefined,
      );
      const journal = this.journal;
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
    return this.appendDurable({
      ...outputUserMessage(user.data, this.sessionId, this.cwd),
      timestamp: user.timestamp,
    });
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
    return this.appendDurable({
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
  get outputRunId(): string | undefined {
    return this.runId;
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
        current.costState?.namespace,
        current.costState?.sessionScopeId,
        current.costState?.accountingSessionId,
      ]);
    const capturedSource = sourceKey(state);
    const events = Object.freeze(this.transcript.getEvents());
    let messages: ReturnType<ExternalMemorySnapshot["readMessages"]> | undefined;
    return Object.freeze({
      sessionId: this.sessionId,
      runId,
      cwd: this.cwd,
      events,
      readMessages: () => {
        // Replay the captured boundary even if the recorder has since advanced.
        // Include the same checkpoint/archive and engine-context rules as a live replay.
        messages ??= Object.freeze(
          Transcript.fromMemoryEvents(runId, events)
            .toConversationMessages()
            .filter((message) => message.role === "user" || message.role === "assistant")
            .map((message) => {
              const content = sanitizeContent(message.content);
              return Object.freeze({
                role: message.role,
                content: typeof content === "string" ? content : JSON.stringify(content),
              });
            }),
        );
        return messages;
      },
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
    const messages = this.transcript.getEvents("message");
    for (let index = messages.length - 1; index >= 0; index--) {
      const event = messages[index];
      if (
        event.data.role === "user" &&
        event.data.injected !== true &&
        (event.data.authority === undefined || event.data.authority === "user")
      )
        return typeof event.data.clientMessageId === "string" && event.data.clientMessageId
          ? event.data.clientMessageId
          : event.id;
    }
    return undefined;
  }

  get hasOpenRun(): boolean {
    return !!this.runId && !this.runClosed && this.isCurrentOutputOwner;
  }

  /** Sticky even when a CLI adapter catches its consumer's callback exception. */
  failOutput(): ExternalRuntimeTurnOutcome {
    this.persistenceFailed = true;
    this.runClosed = true;
    this.outcome = {
      ok: false,
      reason: "model_error",
      streamed: true,
      text: "Session output recovery is incomplete; no further CLI request was started.",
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
    });
    this.runClosed = true;
    this.outcome = {
      ...this.outcome,
      ok: reason === "completed",
      reason,
      ...(kind ? { completionKind: kind } : {}),
      streamed: true,
    };
    return event;
  }

  onEvent(event: StreamEvent, providerTerminalOnly = false): StreamEvent | undefined {
    if (!this.runId && event.type === "session_started") return event;
    // The durable owner proof runs for every durable event and the first delta
    // of each pending run; later deltas rely on the in-memory generation fence
    // until their merged run is committed (at most one flush interval later).
    if (!isStreamDelta(event) || !this.deltaJournal?.hasPending) this.assertOwner();
    else if (!this.manager.isSessionGenerationCurrent(this.sessionId))
      throw new Error("Session output owner was closed");
    if (this.persistenceFailed) throw new Error("Session output recovery is incomplete");
    if (this.outcome || this.runClosed) return undefined;
    switch (event.type) {
      case "text_delta":
        // Assistant prose after a tool call closes that call's block, so settle
        // any held tool_use first to keep transcript order faithful.
        this.commitAllDeferredToolUses();
        this.flushToolUseMessage();
        this.textBuffer += event.text;
        this.finalText += event.text;
        this.replyText += event.text;
        break;
      case "tool_use_start": {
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
        this.unresolvedTools.set(event.toolCall.id, event.toolCall.toolName);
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
        this.replyText = "";
        this.commitDeferredToolUse(event.result.id);
        this.flushToolUseMessage();
        this.transcript.appendToolResult(
          event.result.id,
          event.result.toolName,
          event.result.result,
          event.result.error,
          event.result.contentBlocks,
        );
        this.unresolvedTools.delete(event.result.id);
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
          (this.provider === "claude-code" ||
            (this.provider === "codex" &&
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
    if (event.type === "turn_complete") event = { ...event, ...this.completedText(event.reason) };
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
    if (event.type === "turn_complete") this.runClosed = true;
    return published;
  }

  finishIfMissing(): ExternalRuntimeTurnOutcome {
    if (!this.outcome)
      this.onEvent({ type: "turn_complete", reason: this.lastError ? "model_error" : "completed" });
    return this.outcome!;
  }

  /**
   * The run's final answer, as native core puts it on `turn_complete.text`,
   * bounded: the answer was already streamed (and journaled) as deltas, and a
   * terminal larger than a Session's live snapshot would evict all of it.
   */
  private completedText(reason: TerminalReason): { text?: string } {
    if (reason !== "completed" || this.lastError || !this.replyText.trim()) return {};
    return { text: boundedTerminalText(this.replyText) };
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
    for (const [toolCallId, toolName] of this.unresolvedTools) {
      this.transcript.appendToolResult(
        toolCallId,
        toolName,
        undefined,
        "External runtime turn ended before this tool returned a result.",
      );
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
        : this.finalText
          ? { text: this.finalText }
          : {}),
    };
  }
}

/**
 * One long-lived producer for cold Session output. A fresh publisher per
 * event re-admitted the journal (full owner and prefix proof) every time.
 */
export class ColdSessionOutput {
  private publisher?: SessionOutputPublisher;

  publish(sessionId: string, event: StreamEvent): StreamEvent {
    const publisher = (this.publisher ??= new SessionOutputPublisher(() => sessionsRoot(), "host"));
    try {
      return publisher.project(sessionId, event) as StreamEvent;
    } catch (error) {
      // Cold output has no run to fence: a recreated Session id is a new
      // Session, exactly as a fresh per-event publisher used to treat it.
      if ((error as { code?: unknown }).code !== OUTPUT_SESSION_REPLACED) throw error;
      publisher.forget(sessionId);
      return publisher.project(sessionId, event) as StreamEvent;
    }
  }
}

/** Identity of a Session directory a recovered runtime may continue; throws once it changed. */
export function externalRecoverySessionIdentity(sessionId: string): string {
  const state = new SessionManager().readSessionState(sessionId);
  const directory = lstatSync(join(sessionsRoot(), sessionId));
  if (!state || directory.isSymbolicLink() || !directory.isDirectory())
    throw new Error("Session changed");
  return JSON.stringify([directory.dev, directory.ino, state.startedAt, state.cwd, state.project]);
}
