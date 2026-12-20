import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  readdirSync,
  renameSync,
  appendFileSync,
  rmSync,
} from "node:fs";
import {
  assertStagedSync,
  discardStagedSync,
  scanRoomHistory,
  scanRoomHistoryAsync,
  stagedIdentity,
  writeFlushClose,
  type StagedIdentity,
} from "./room-history.js";
export type { RoomHistoryPage, RoomHistoryRequest } from "./room-history.js";
import { randomUUID } from "node:crypto";
import {
  assertRoomInputAvailable,
  reserveRoomInput,
  UncertainRoomInput,
} from "./room-input-reservation.js";
import { resolve } from "node:path";
import type { MobileRoomAttachmentParams } from "@cjhyy/code-shell-core/session-v2";
import { previewKind, readSessionAttachment } from "../session-attachment.js";
import { historyAttachmentInput, type InputAttachmentMeta } from "@cjhyy/code-shell-core/internal";
import type { RoomAgentEvent } from "./room-agent-event.js";
import {
  roomAttachmentScope,
  RoomHistoryReader,
  isValidRoomId,
  defaultRoomName,
  parseRoomMeta,
  parseRoomMessage,
  readBoundedUtf8File,
  validRoomModelKey,
  MAX_ROOM_META_BYTES,
  MAX_ROOM_MESSAGE_BYTES,
} from "./room-history-reader.js";
export { RoomHistoryReader, isValidRoomId } from "./room-history-reader.js";
import { createRoomModelTrace } from "./room-model-tracing.js";
import {
  RoomItemDetails,
  type RoomItemDetailIo,
  type RoomItemDetailRef,
  type RoomItemDetailRequest,
} from "./room-item-detail.js";
import { RoomWriterOccupiedError } from "./room-process-owner.js";
import { roomInputReceipt } from "./room-input-receipts.js";
import {
  RoomTurnEvents,
  type RoomTurnAuthority,
  type RoomTurnContext,
  type RoomTurnDelivery,
  type RoomTurnInput,
} from "./room-turn.js";
export type { RoomTurnAuthority, RoomTurnContext, RoomTurnDelivery, RoomTurnInput } from "./room-turn.js";

/** Minimum gap between lastActiveAt writes used by idle pruning. */
const LAST_ACTIVE_THROTTLE_MS = 10_000;
const MAX_ROOM_ENTRIES = 10_000;

function syncRoomDirectory(path: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export type RoomPermissionMode = "default" | "acceptEdits" | "bypassPermissions";

/**
 * Tools whose `can_use_tool` control request is a structured host call, not a
 * yes/no permission gate, AND for which we have nothing to collect from the
 * user — so a plain allow/deny card is a dead end and we auto-allow instead
 * (echoing the original input back as updatedInput). Skill is the only one:
 * it just needs its args echoed.
 *
 * AskUserQuestion is handled separately (NOT here): it needs the user's actual
 * choice, baked into updatedInput.answers — auto-allowing the unanswered input
 * is what made claude report "The user did not answer the questions".
 */
const AUTO_ALLOW_TOOLS = new Set(["Skill"]);

/**
 * Build the `updatedInput` that answers an AskUserQuestion `can_use_tool`
 * request. Empirically (claude CLI, verified against the live control protocol
 * + the Agent SDK docs), the answer must go in an `answers` RECORD keyed by each
 * question's `question` text, with STRING values (arrays/objects fail schema
 * validation). For multiSelect the caller joins chosen labels with ", ". The
 * original `questions` array is passed through (claude validates against it).
 * `answersByQuestion` maps question text → answer string.
 */
export function buildAskUserUpdatedInput(
  input: unknown,
  answersByQuestion: Record<string, string>,
): Record<string, unknown> {
  const obj = (input ?? {}) as Record<string, unknown>;
  const questions = Array.isArray(obj.questions) ? obj.questions : [];
  const answers: Record<string, string> = {};
  for (const q of questions) {
    const text = (q as { question?: unknown })?.question;
    if (typeof text === "string" && typeof answersByQuestion[text] === "string") {
      answers[text] = answersByQuestion[text];
    }
  }
  return { ...obj, answers };
}

type AskUserQuestionPrompt = {
  question: string;
  header?: string;
  options: string[];
  multiSelect: boolean;
};

function parseAskUserQuestion(value: unknown): AskUserQuestionPrompt | undefined {
  const q = value as
    | { question?: unknown; header?: unknown; options?: unknown; multiSelect?: unknown }
    | undefined;
  if (!q || typeof q.question !== "string") return undefined;
  const options = Array.isArray(q.options)
    ? q.options
        .map((o) => (o as { label?: unknown })?.label)
        .filter((l): l is string => typeof l === "string")
    : [];
  return {
    question: q.question,
    header: typeof q.header === "string" ? q.header : undefined,
    options,
    multiSelect: q.multiSelect === true,
  };
}

/**
 * Parse an AskUserQuestion input into the first question's prompt/header/options
 * so the UI can render a choice card. Returns undefined for a non-AskUser /
 * malformed input (no questions), which the caller treats as "fall back to
 * auto-allow".
 */
export function askUserPrompt(input: unknown): AskUserQuestionPrompt | undefined {
  const obj = (input ?? {}) as Record<string, unknown>;
  return parseAskUserQuestion(Array.isArray(obj.questions) ? obj.questions[0] : undefined);
}

/** Every well-formed question of one AskUserQuestion request, in order. One
 * control request carries them all and is answered exactly once, so the UI
 * must collect every answer before responding. */
function askUserQuestions(input: unknown): AskUserQuestionPrompt[] {
  const obj = (input ?? {}) as Record<string, unknown>;
  if (!Array.isArray(obj.questions)) return [];
  return obj.questions.flatMap((q) => parseAskUserQuestion(q) ?? []);
}

/** Which external CLI backs the room. "claude-code" drives `claude` (long-lived
 *  stdin process with per-tool approval); "codex" drives `codex exec` (one
 *  process per turn, resumed by thread id, no per-tool approval — the sandbox
 *  tier chosen at open is the only guardrail). */
export type RoomKind = "claude-code" | "codex";

/** Exact external-session identity proved by the host's transcript locator.
 * RoomManager deliberately does not know CLI-specific transcript paths; the
 * host resolves those paths and returns the identity read from disk. */
export interface LinkedSessionTarget {
  externalSessionId: string;
  cwd: string;
  kind: RoomKind;
}

export interface RoomMeta {
  id: string;
  name: string;
  cwd: string;
  kind: RoomKind;
  permissionMode: RoomPermissionMode;
  /** Host-validated runtime catalog key; absence keeps the CLI default. */
  modelKey?: string;
  createdAt: number;
  lastActiveAt: number;
  /** Session/thread id to resume: claude's session_id OR codex's thread_id.
   *  (Named claudeSessionId for back-compat with persisted room.json files.) */
  claudeSessionId?: string;
  /** Persisted capability boundary for a room bound from an external CLI
   * transcript. While set, ordinary open/send calls cannot start an agent;
   * only takeOverLinkedSession may clear it after revalidating the tuple. */
  linkedSessionMode?: "observe-only";
}

export type RoomOpenStatus = "running" | "missing" | "observing";

/** Why a room cannot change its spawn-time permission mode right now. */
export type RoomBusyReason = "switching" | "retiring" | "turn" | "approval" | "queued";

const ROOM_BUSY_MESSAGES: Record<RoomBusyReason, string> = {
  queued:
    "该 CLI 会话有排队、失败或无法确认的消息，它们按当前权限模式提交；请先在队列中处理后再切换模型或权限模式。",
  switching: "该 CLI 会话正在切换模型或权限模式，请稍后重试。",
  retiring:
    "该 CLI 会话的旧进程仍未确认退出；为避免两个进程同时写入同一会话，暂不启动新进程，请稍后重试。",
  turn: "该 CLI 会话仍有任务在运行或排队，请先停止或等待完成后再切换模型或权限模式。",
  approval: "该 CLI 会话有待处理的审批或提问，请先处理后再切换模型或权限模式。",
};

export class RoomBusyError extends Error {
  constructor(readonly reason: RoomBusyReason) {
    super(ROOM_BUSY_MESSAGES[reason]);
    this.name = "RoomBusyError";
  }
}

/** Stable code of RoomInputAcceptedError; callers branch on it, never on text. */
export const ROOM_INPUT_ACCEPTED = "ROOM_INPUT_ACCEPTED";

/**
 * The CLI accepted the input, but recording it (history, trace, echo) failed.
 * The turn may be running: it must never be retried as if it were rejected.
 */
export class RoomInputAcceptedError extends Error {
  readonly code = ROOM_INPUT_ACCEPTED;
  constructor(cause: unknown) {
    super(
      `CLI 已接收这条消息，但会话记录保存失败（${cause instanceof Error ? cause.message : String(cause)}）。请先核对 CLI 会话，不要重复发送。`,
      { cause },
    );
    this.name = "RoomInputAcceptedError";
  }
}

/** The room or its process changed between planning and applying a mode change. */
export class RoomStateChangedError extends Error {
  constructor(message = "CLI 会话状态已变化，请重新选择权限模式。") {
    super(message);
    this.name = "RoomStateChangedError";
  }
}

/**
 * Read-only plan for opening an external CLI session under a mode. A Host may
 * ask for authorization between plan and apply; apply re-validates every field.
 */
export interface RoomSessionOpenPlan {
  /** Existing room id, or an id reserved for the room apply() will create. */
  roomId: string;
  created: boolean;
  sessionId: string;
  /** Canonical directory the CLI process will run in. */
  cwd: string;
  kind: RoomKind;
  /** Live process mode, else persisted mode; undefined for a new room. */
  fromMode?: RoomPermissionMode;
  toMode: RoomPermissionMode;
  toModelKey?: string;
  /** False when metadata and any live process already run in toMode. */
  change: boolean;
  /** True when a process is live now (an unchanged open will reuse it). */
  live: boolean;
  observing: boolean;
  /** Open for viewing only: never starts or replaces a process. A live
   * process is reused untouched; otherwise only metadata is written and the
   * CLI starts lazily on the first send / mode or model switch / takeover. */
  view: boolean;
  revision: number;
}

export interface RoomSessionOpenResult {
  roomId: string;
  /** "idle": the room exists but no process runs (a view-only open). */
  status: RoomOpenStatus | "idle";
  mode: RoomPermissionMode;
  modelKey?: string;
  changed: boolean;
}

function canonicalDirectory(path: string): string {
  const absolute = resolve(path);
  try {
    // Match fs.promises.realpath used by project authorization, including Windows 8.3 aliases.
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

export interface RoomMessage {
  seq: number;
  ts: number;
  from: "user" | "agent" | "system";
  type: string;
  text?: string;
  tool?: string;
  summary?: string;
  reason?: string;
  isError?: boolean;
  /** claude's tool_use block id — present on `tool` (the start) and
   *  `tool_result` (the matching result) so the UI can pair them by id rather
   *  than guessing "the last open tool". Absent on legacy messages. */
  toolId?: string;
  /** Full structured tool_use input (e.g. a sub-agent's `prompt`) on `tool`
   *  messages. `summary` is a lossy one-field preview; `args` is what the tool
   *  card expands to so the real parameters are visible. Absent on legacy
   *  messages that predate args persistence. */
  args?: Record<string, unknown>;
  /** `tool_result` only: where the full public result is kept (never the body itself). */
  detail?: RoomItemDetailRef;
  /** Durable external transcript provenance, scoped to its actual file incarnation. */
  transcriptSource?: string;
  attachments?: Array<
    import("@cjhyy/code-shell-core").MobileHistoryAttachment & { path: string; sha256?: string }
  >;
  attachmentScope?: string;
  /** Exact mobile intent receipt, durable alongside its accepted user turn. */
  clientMessageId?: string;
  clientDeviceId?: string;
  clientIntentHash?: string;
}
export interface RoomInputReceipt {
  clientMessageId: string;
  clientDeviceId: string;
  clientIntentHash: string;
}

/** Accept legacy attachment metadata while requiring only the fields a room needs. */
export interface RoomAttachment extends Partial<InputAttachmentMeta> {
  path: string;
  size: number;
}

const ROOM_ATTACHMENT_START = "<codeshell-image-attachments>";
const ROOM_ATTACHMENT_END = "</codeshell-image-attachments>";

function roomAttachmentSummary(
  attachments: RoomAttachment[],
  roomId: string,
): NonNullable<RoomMessage["attachments"]> {
  const stored = historyAttachmentInput(attachments as InputAttachmentMeta[], roomId, "");
  return attachments.map((attachment) => {
    const file = stored?.files.find((candidate) => candidate.attachmentId === attachment.id);
    return {
      name: attachment.originalName ?? attachment.relPath ?? attachment.path,
      mime: attachment.mime,
      size: attachment.size,
      path: attachment.relPath ?? attachment.path,
      ...(file && {
        attachmentId: file.attachmentId,
        sha256: file.sha256,
        preview: previewKind(file),
        ...(file.width && file.height && { width: file.width, height: file.height }),
      }),
    };
  });
}

export function roomTurnText(text: string, attachments: RoomAttachment[]): string {
  if (attachments.length === 0) return text;
  const paths = attachments.map(
    (attachment) => `- ${attachment.relPath ?? attachment.path} (${attachment.mime ?? "image"})`,
  );
  return [
    text.trim(),
    ROOM_ATTACHMENT_START,
    "The following images are available as workspace-relative files:",
    ...paths,
    ROOM_ATTACHMENT_END,
  ]
    .filter(Boolean)
    .join("\n");
}

export function stripRoomAttachmentBlock(text: string): string {
  const start = text.indexOf(ROOM_ATTACHMENT_START);
  if (start < 0) return text;
  const end = text.indexOf(ROOM_ATTACHMENT_END, start);
  return (
    end < 0
      ? text.slice(0, start)
      : `${text.slice(0, start)}${text.slice(end + ROOM_ATTACHMENT_END.length)}`
  ).trim();
}

/**
 * Minimal interface a resident agent must satisfy, so RoomManager can be unit
 * tested with a fake (no real claude process).
 */
export interface RoomAgent {
  start(): void;
  send(text: string): boolean;
  /** Async providers must report delivery explicitly and publish through the attempt's sink. */
  submitTurn?(input: RoomTurnInput, context: RoomTurnContext): Promise<RoomTurnDelivery>;
  isRunning(): boolean;
  /** Lazy room processes can be logically open before their first thread/resume. */
  hasConnectedThread?(thread: string): boolean;
  stop(): void;
  /** Stop, then resolve true only after the process has really exited. A
   * replacement for the same external session must not start before that. */
  stopAndWait?(timeoutMs: number): Promise<boolean>;
  /** True while a turn process is alive. Codex spawns one child per turn and
   * that child can outlive the parsed turn_end. Agents without this hook are
   * tracked by accepted-input / turn_end accounting. */
  isBusy?(): boolean;
  /** Resolves once the spawned process exists; rejects for a failed spawn. */
  whenStarted?(): Promise<void>;
  respondControl?(
    requestId: string,
    decision: { behavior: "allow"; updatedInput?: unknown } | { behavior: "deny"; message: string },
  ): void;
}

export interface RoomAgentFactory {
  (room: RoomMeta, onEvent: (event: RoomAgentEvent) => void): RoomAgent;
}

export interface RoomManagerOptions {
  rootDir: string; // <userData>/mobile-remote/rooms
  createAgent: RoomAgentFactory;
  onRoomCreated?(room: Readonly<RoomMeta>): void;
  beforeTurn?(room: Readonly<RoomMeta>): Promise<void>;
  onTurnAccepted?(
    room: Readonly<RoomMeta>,
    displayText: string,
    runId: string,
    assertCurrent: () => void,
  ): ((answer: string) => void) | undefined;
  /** Tests replace the item-detail filesystem effects. */
  itemDetailIo?: RoomItemDetailIo;
  /** Explicit Host-owned model history target; never derived from room/client input. */
  modelTracing?: {
    storageDir: string;
    parameters?: (room: Readonly<RoomMeta>) => Record<string, unknown>;
  };
  /** Locate an already-running external CLI transcript without starting a CLI.
   * Returning null means the transcript is absent. The returned identity is
   * checked again here so a stale or mismatched locator fails closed. */
  resolveLinkedSession?: (
    target: Readonly<LinkedSessionTarget>,
  ) => LinkedSessionTarget | null | undefined;
  /** Throws while a background task (DriveAgent) may still be writing this
   * external session. Checked before any resident agent can start on it, so
   * desktop and phone entry points share one ownership gate. */
  assertExternalSessionAvailable?: (externalSessionId: string, kind: RoomKind) => void;
  /** Host start policy, checked before ANY resident agent is created (open,
   * send's implicit open, session open, takeover). Throwing refuses the start.
   * Persisted metadata alone is never an authorization: the Host decides. */
  authorizeStart?: (room: Readonly<RoomMeta>) => void;
  /** Look for another Host room owner before staging a Codex input. */
  assertRoomWriterAvailable?: (room: Readonly<RoomMeta>) => void;
  /** Bound on waiting for a retired process during a mode handoff. */
  processExitTimeoutMs?: number;
  /** Called after an explicit close() (not after a process exit). */
  onRoomClosed?: (roomId: string) => void;
  /** Called when a room's process state changed without a caller to report
   * it: a failed mode handoff after the old process exited, a failed first
   * start, or a retired process finally proven gone. Hosts republish the
   * room's authoritative state to every view. */
  onRoomStateChanged?: (roomId: string) => void;
  /** Called whenever a room gains a new persisted message (push to phone). */
  onMessage: (roomId: string, msg: RoomMessage) => void;
  /** Called when a room's resident agent requests tool-use approval. For
   *  AskUserQuestion, `askUser` carries the parsed prompt + options so the UI
   *  renders a choice card; the user's pick is routed back via respondApproval's
   *  `answer` field and baked into updatedInput.answers here in main. */
  onApprovalRequest?: (
    roomId: string,
    req: {
      requestId: string;
      toolName: string;
      displayName?: string;
      input: unknown;
      description?: string;
      askUser?: AskUserQuestionPrompt & { questions?: AskUserQuestionPrompt[] };
    },
  ) => void;
  /** Called after a room's resident process exits or the room is explicitly
   * closed. Live transcript followers use it as their natural terminal hook. */
  onRoomEnded?: (roomId: string) => void;
  now?: () => number;
}

/**
 * Owns room lifecycle and the on-disk message log (the authoritative source).
 * A room's resident agent is started on open() and its normalized events are
 * appended to messages.jsonl and mirrored via onMessage. seq is monotonic per
 * room so the phone can sync incrementally.
 */
export class RoomManager extends RoomHistoryReader {
  private agents = new Map<string, RoomAgent>();
  /** Permission mode each live agent was spawned with. The mode is a spawn-time
   * CLI argument, so room metadata alone cannot prove what a process runs. */
  private agentModes = new WeakMap<RoomAgent, RoomPermissionMode>();
  /** Accepted inputs minus turn_end per room, for agents without isBusy(). A
   * Claude resident process queues several inputs; each ends with a result. */
  private readonly occupied = new Set<string>();
  isThreadOccupied(id: string) { return this.occupied.has(id); }
  private turnCounts = new Map<string, number>();
  /** In-flight mode handoff per room. close() deletes it, so a handoff that is
   * waiting for the old process can never reopen a room the user closed. */
  private transitions = new Map<string, symbol>();
  /** Detached processes not yet proven exited. This is a process-safety fence,
   * independent of any operation: close() and cancellation leave it in place,
   * and no agent may start for the room until the process has really exited,
   * so one external session never has two writers. */
  private retiring = new Map<string, RoomAgent>();
  private retiringProbes = new Map<string, Promise<boolean>>();
  /** Bumped on every change to a room's process or mode, so a Host approval
   * granted for one state cannot be applied to another. */
  private revisions = new Map<string, number>();
  private modelTraces = new Map<string, ReturnType<typeof createRoomModelTrace>>();
  /** Rooms whose visible output is currently sourced from the external CLI's
   * transcript tail. While present, the resident agent's stdout mirror is
   * suppressed so the same CLI output is not pushed twice. */
  private transcriptFollowedRooms = new Set<string>();
  /** Pending AskUserQuestion control requests, keyed by `${roomId}:${requestId}`.
   *  Holds the raw tool input so respondApproval can bake the user's answer into
   *  the `answers` record the CLI expects. Cleared on response. */
  private pendingAskUser = new Map<string, unknown>();
  /** Original server-observed tool inputs for ordinary approvals. The response
   * client may approve or deny, but must not replace the command/path it saw. */
  private pendingApprovalInputs = new Map<string, unknown>();
  /** User turns are echoed immediately for responsive room UX. When a
   * transcript follower later sees the same CLI-written user line, this queue
   * suppresses that duplicate. */
  private readonly transcriptSources = new Map<string, Set<string>>();
  private pendingTranscriptUserEchoes = new Map<string, Array<{ text: string; ts: number }>>();
  /**
   * Rooms whose agent events must be buffered instead of handled immediately.
   *
   * Only set for the duration of `agent.send()` inside `send()`: acceptance has
   * to be known before the user turn is persisted, but the user turn must still
   * come FIRST in the history. An agent that emits synchronously from send()
   * would otherwise have its reply appended ahead of the prompt it answers.
   */
  private deferredEmitRooms = new Set<string>();
  private deferredEmits = new Map<string, RoomAgentEvent[]>();
  private readonly pendingTurns = new Map<string, {
    receipt: RoomInputReceipt;
    controller: AbortController;
    result: Promise<boolean>;
  }>();
  /** The scoped stream owns live output for this connection, including after acceptance. */
  private readonly turnStreams = new Map<string, RoomTurnEvents>();
  private readonly codexInput = new WeakMap<RoomAgent, Pick<RoomMessage, "seq" | "clientMessageId">>();
  /**
   * Last assigned message seq per room, so appends do not re-read the whole
   * JSONL. Seeded lazily from disk on the first append after startup; dropped
   * when the room's messages are deleted so the next append re-derives it.
   */
  private readonly messageStampByRoom = new Map<string, string>();
  private messageStamp(id: string): string {
    const stat = lstatSync(this.msgPath(id));
    return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
  }
  private lastSeqByRoom = new Map<string, number>();
  /** Throttled lastActiveAt bookkeeping — see touchLastActive. */
  private pendingLastActive = new Map<string, number>();
  private lastActiveWrittenAt = new Map<string, number>();
  private now: () => number;
  private readonly failedWrites = new Set<string>();
  private readonly preparingInputReceipts = new Map<string, Promise<void>>();
  private readonly inputReceipts = new Map<
    string,
    { stamp: string; intents: Map<string, string> }
  >();
  private hostTurnHooks: {
    hasPendingTurns?: (roomId: string) => boolean;
    beforeClose?: (roomId: string) => void;
  } = {};

  /** Drop all pending AskUser entries for a room. Called when its agent goes
   *  away (exit/close) so a request that can no longer be answered doesn't leak
   *  in the map (small memory leak) and its approval card doesn't hang until the
   *  5-min timeout. Keys are `${roomId}:${requestId}`. */
  private clearPendingApprovals(roomId: string): void {
    const prefix = `${roomId}:`;
    for (const key of this.pendingAskUser.keys()) {
      if (key.startsWith(prefix)) this.pendingAskUser.delete(key);
    }
    for (const key of this.pendingApprovalInputs.keys()) {
      if (key.startsWith(prefix)) this.pendingApprovalInputs.delete(key);
    }
  }

  private readonly itemDetails: RoomItemDetails;
  constructor(private readonly opts: RoomManagerOptions) {
    mkdirSync(opts.rootDir, { recursive: true, mode: 0o700 });
    super(opts.rootDir);
    this.itemDetails = new RoomItemDetails((id) => this.roomDir(id), opts.itemDetailIo);
    this.now = opts.now ?? (() => Date.now());
    if (process.platform !== "win32") chmodSync(opts.rootDir, 0o700);
  }

  private writeRoomMeta(id: string, meta: RoomMeta): void {
    const target = this.metaPath(id);
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    // Exclusive create, then identity: never adopt, publish or remove another writer's file.
    const fd = openSync(temporary, "wx", 0o600);
    let identity: StagedIdentity | undefined;
    let published = false;
    try {
      try {
        identity = stagedIdentity(fd);
      } catch (error) {
        try {
          closeSync(fd);
        } catch {
          /* the identity failure is the one reported */
        }
        throw error;
      }
      writeFlushClose(fd, `${JSON.stringify(meta, null, 2)}\n`);
      assertStagedSync(temporary, identity);
      renameSync(temporary, target);
      published = true;
      syncRoomDirectory(this.roomDir(id));
    } finally {
      // Preserve the original metadata persistence error.
      if (!published) discardStagedSync(temporary, identity);
    }
  }

  // The Server history entry only projects metadata. The room owner supplies the byte reader.
  readHistoryAttachment(ref: Omit<MobileRoomAttachmentParams, "hostId">, signal: AbortSignal) {
    return this.withHistoryAttachment(readSessionAttachment, ref, signal);
  }

  private appendRoomMessage(id: string, msg: RoomMessage): void {
    const target = this.msgPath(id);
    let serialized = JSON.stringify(msg);
    if (Buffer.byteLength(serialized, "utf8") > MAX_ROOM_MESSAGE_BYTES) {
      throw new Error("room message exceeds the size limit");
    }
    const created = !existsSync(target);
    const fd = openSync(target, "a+", 0o600);
    try {
      if (process.platform !== "win32") fchmodSync(fd, 0o600);
      const size = fstatSync(fd).size;
      let prefix = "";
      if (size > 0) {
        const lastByte = Buffer.allocUnsafe(1);
        readSync(fd, lastByte, 0, 1, size - 1);
        if (lastByte[0] !== 0x0a) prefix = "\n";
      }
      if (msg.attachments?.some((file) => file.attachmentId)) {
        const room = this.getRoom(id);
        if (!room) throw new RoomStateChangedError();
        msg.attachmentScope = roomAttachmentScope(room);
        for (const file of msg.attachments)
          if (file.attachmentId) file.offset = size + prefix.length;
        serialized = JSON.stringify(msg);
        if (Buffer.byteLength(serialized) > MAX_ROOM_MESSAGE_BYTES)
          throw new Error("room message exceeds the size limit");
      }
      appendFileSync(fd, `${prefix}${serialized}\n`, "utf-8");
      fsyncSync(fd);
      if (created) syncRoomDirectory(this.roomDir(id));
    } catch (error) {
      this.failedWrites.add(id);
      throw error;
    } finally {
      closeSync(fd);
    }
  }

  createRoom(input: {
    name?: string;
    cwd: string;
    kind?: RoomKind;
    permissionMode?: RoomPermissionMode;
    claudeSessionId?: string;
    modelKey?: string;
    linkedSessionMode?: "observe-only";
  }): RoomMeta {
    return this.createRoomWithId(this.mintRoomId(), input);
  }

  private mintRoomId(): string {
    return `room_${this.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  private createRoomWithId(id: string, input: Parameters<RoomManager["createRoom"]>[0]): RoomMeta {
    if (
      !input ||
      typeof input.cwd !== "string" ||
      !input.cwd ||
      input.cwd.length > 32_768 ||
      input.cwd.includes("\0") ||
      (input.name !== undefined &&
        (typeof input.name !== "string" ||
          !input.name.trim() ||
          input.name.length > 512 ||
          input.name.includes("\0"))) ||
      (input.kind !== undefined && input.kind !== "claude-code" && input.kind !== "codex") ||
      (input.permissionMode !== undefined &&
        input.permissionMode !== "default" &&
        input.permissionMode !== "acceptEdits" &&
        input.permissionMode !== "bypassPermissions") ||
      (input.claudeSessionId !== undefined &&
        (typeof input.claudeSessionId !== "string" ||
          input.claudeSessionId.length > 4_096 ||
          input.claudeSessionId.includes("\0"))) ||
      (input.modelKey !== undefined &&
        !validRoomModelKey(input.modelKey, input.kind ?? "claude-code")) ||
      (input.linkedSessionMode !== undefined && input.linkedSessionMode !== "observe-only")
    ) {
      throw new Error("invalid room metadata");
    }
    if (!isValidRoomId(id) || existsSync(this.roomDir(id))) throw new RoomStateChangedError();
    const meta: RoomMeta = {
      id,
      name: input.name ?? defaultRoomName(input.cwd),
      cwd: input.cwd,
      kind: input.kind ?? "claude-code",
      permissionMode: input.permissionMode ?? "default",
      createdAt: this.now(),
      lastActiveAt: this.now(),
      claudeSessionId: input.claudeSessionId,
      modelKey: input.modelKey,
      linkedSessionMode: input.linkedSessionMode,
    };
    mkdirSync(this.roomDir(id), { recursive: true, mode: 0o700 });
    syncRoomDirectory(this.opts.rootDir);
    this.writeRoomMeta(id, meta);
    // Audit anchor: the first line records how the room was opened (cwd +
    // permission mode), so messages.jsonl is self-describing for "what could
    // this room do" forensics.
    this.append(id, {
      from: "system",
      type: "room_created",
      text: `cwd=${meta.cwd} permission=${meta.permissionMode}`,
    });
    this.opts.onRoomCreated?.(meta);
    return meta;
  }

  listRooms(): RoomMeta[] {
    if (!existsSync(this.opts.rootDir)) return [];
    const rooms: RoomMeta[] = [];
    this.assertRootUnchanged();
    for (const entry of readdirSync(this.opts.rootDir).slice(0, MAX_ROOM_ENTRIES)) {
      if (!isValidRoomId(entry)) continue;
      try {
        const p = this.metaPath(entry);
        if (!existsSync(p)) continue;
        const room = parseRoomMeta(JSON.parse(readBoundedUtf8File(p, MAX_ROOM_META_BYTES)), entry);
        if (room) rooms.push(room);
      } catch {
        /* skip corrupt */
      }
    }
    return rooms.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  private nextSeq(id: string): number {
    // Scan the file ONCE per room, then keep the counter in memory.
    //
    // This used to call getMessages(id, 0) on every append — a full synchronous
    // read + JSON.parse of the entire messages.jsonl just to learn the last seq.
    // Appending N messages therefore cost O(N²) parsing, all of it on the remote
    // host's event loop: a long-lived room progressively slowed down new
    // messages, heartbeats and every other WebSocket client. (Measured: ~32s to
    // write 2,000 short messages.)
    if (this.failedWrites.has(id))
      throw new Error("room persistence failed; reopen after inspecting its history");
    const cached = this.lastSeqByRoom.get(id);
    if (cached !== undefined) {
      if (this.messageStampByRoom.get(id) !== this.messageStamp(id)) {
        this.failedWrites.add(id);
        throw new Error("room history changed outside this writer; inspect it before reopening");
      }
      const next = cached + 1;
      this.lastSeqByRoom.set(id, next);
      return next;
    }
    const path = this.msgPath(id);
    const next = existsSync(path) ? scanRoomHistory(path, parseRoomMessage) + 1 : 1;
    this.lastSeqByRoom.set(id, next);
    return next;
  }

  /** One bounded chunk of a tool result body, scoped to this room and its tool call. */
  readItemDetail(roomId: string, request: RoomItemDetailRequest) {
    if (!this.getRoom(roomId)) throw new RoomStateChangedError();
    return this.itemDetails.read(roomId, request);
  }

  private append(id: string, partial: Omit<RoomMessage, "seq" | "ts">): RoomMessage {
    const ts = this.now();
    const previousCachedSeq = this.lastSeqByRoom.get(id);
    const seq = this.nextSeq(id);
    const msg: RoomMessage = { seq, ts, ...partial };
    try {
      this.appendRoomMessage(id, msg);
      const stamp = this.messageStamp(id);
      this.messageStampByRoom.set(id, stamp);
      const receipts = this.inputReceipts.get(id);
      if (receipts) {
        receipts.stamp = stamp;
        if (msg.clientMessageId && msg.clientDeviceId && msg.clientIntentHash)
          receipts.intents.set(
            JSON.stringify([msg.clientDeviceId, msg.clientMessageId]),
            msg.clientIntentHash,
          );
      }
    } catch (error) {
      // Sequence assignment is a commit effect, not an attempt counter. A
      // failed serialization/write must not leave a phantom gap in memory.
      if (this.lastSeqByRoom.get(id) === seq) {
        if (previousCachedSeq === undefined) this.lastSeqByRoom.delete(id);
        else this.lastSeqByRoom.set(id, previousCachedSeq);
      }
      throw error;
    }
    // Touch lastActiveAt so idle-based pruning measures real activity, not just
    // creation time — a room chatted with daily should never be reaped.
    this.touchLastActive(id, ts);
    try {
      this.opts.onMessage(id, msg);
    } catch {
      // Persistence is authoritative. A broken live-push subscriber must not
      // make the caller retry a message that is already safely on disk.
    }
    return msg;
  }

  /**
   * Refresh the room's `lastActiveAt`, throttled.
   *
   * This re-read and rewrote the whole room.json on EVERY appended message. The
   * field only feeds idle-based pruning (measured in hours), so second-level
   * precision is worthless while the write cost is paid per message — together
   * with the old full-history seq scan it made a busy room progressively slower.
   *
   * Writes at most once per THROTTLE window per room; `flushLastActive` forces
   * one out at close/prune time so a room that goes quiet still records its real
   * last activity.
   */
  private touchLastActive(id: string, ts: number): void {
    this.pendingLastActive.set(id, ts);
    const lastWrite = this.lastActiveWrittenAt.get(id) ?? 0;
    if (ts - lastWrite < LAST_ACTIVE_THROTTLE_MS) return;
    this.flushLastActive(id);
  }

  /** Persist a pending lastActiveAt immediately, if there is one. */
  private flushLastActive(id: string): void {
    const ts = this.pendingLastActive.get(id);
    if (ts === undefined) return;
    this.pendingLastActive.delete(id);
    const meta = this.getRoom(id);
    if (!meta) return;
    this.lastActiveWrittenAt.set(id, ts);
    this.writeRoomMeta(id, { ...meta, lastActiveAt: ts });
  }

  /** Persist the room's resume id (claude session_id / codex thread_id) so the
   *  next open() can continue the same conversation. No-op if unchanged. */
  setRoomSessionId(id: string, sessionId: string): void {
    const meta = this.getRoom(id);
    if (!meta || meta.claudeSessionId === sessionId) return;
    this.writeRoomMeta(id, { ...meta, claudeSessionId: sessionId });
  }

  latestSeq(id: string): number {
    if (this.failedWrites.has(id)) throw new Error("room persistence failed");
    const cached = this.lastSeqByRoom.get(id);
    if (cached !== undefined) return cached;
    const path = this.msgPath(id);
    return existsSync(path) ? scanRoomHistory(path, parseRoomMessage) : 0;
  }

  hasTranscriptHistory(id: string): boolean {
    let found = false;
    const file = this.msgPath(id);
    if (existsSync(file))
      scanRoomHistory(file, parseRoomMessage, (message) => {
        if (message.transcriptSource) found = true;
      });
    return found;
  }

  beginTranscriptFollow(id: string): void {
    if (this.getRoom(id)) this.transcriptFollowedRooms.add(id);
  }

  endTranscriptFollow(id: string): void {
    this.transcriptFollowedRooms.delete(id);
  }

  /** Persist normalized transcript-tail messages through the same seq/history/
   * broadcast path as resident-agent output. */
  /** False while the room's own driver runs a turn: that output is the driver's. */
  ingestTranscriptMessages(id: string, messages: Omit<RoomMessage, "seq" | "ts">[]): boolean {
    if (this.turnStreams.has(id)) return false;
    if (!messages.length) return true;
    if (!this.transcriptFollowedRooms.has(id) || !this.getRoom(id))
      throw new Error("transcript room is not active");
    let sources = this.transcriptSources.get(id);
    if (!sources) {
      sources = new Set<string>();
      const path = this.msgPath(id);
      if (existsSync(path))
        scanRoomHistory(path, parseRoomMessage, (message) => {
          if (message.transcriptSource) sources!.add(message.transcriptSource);
        });
      this.transcriptSources.set(id, sources);
    }
    for (const message of messages) {
      const source = message.transcriptSource;
      if (
        source !== undefined &&
        (typeof source !== "string" ||
          source.length > 200 ||
          !/^[0-9a-f-]{36}:[0-9]+:[0-9]+$/.test(source))
      )
        throw new Error("invalid transcript source coordinate");
      if (source && sources.has(source)) continue;
      if (message.from === "user" && typeof message.text === "string") {
        const text = stripRoomAttachmentBlock(message.text);
        const pending = this.pendingTranscriptUserEchoes.get(id);
        const cutoff = this.now() - 60_000;
        while (pending?.length && pending[0]!.ts < cutoff) pending.shift();
        const matched = pending?.[0]?.text === text;
        if (matched) pending!.shift();
        if (pending?.length === 0) this.pendingTranscriptUserEchoes.delete(id);
        if (!matched) this.append(id, { ...message, text });
        else if (source)
          this.append(id, { from: "system", type: "transcript_echo", transcriptSource: source });
      } else {
        this.append(id, message);
      }
      if (source) sources.add(source);
    }
    return true;
  }

  /** Monotonic per-room state revision; see `revisions`. */
  roomRevision(id: string): number {
    return this.revisions.get(id) ?? 0;
  }

  private bumpRevision(id: string): void {
    this.revisions.set(id, this.roomRevision(id) + 1);
  }

  /** The room bound to an external session. Reuse must match BOTH id and kind:
   * a codex thread id and a claude session id share the `claudeSessionId`
   * field, so a bare id match could hand back the other CLI's room. */
  findSessionRoom(sessionId: string, kind: RoomKind): RoomMeta | undefined {
    if (!sessionId) return undefined;
    return this.listRooms().find((r) => r.claudeSessionId === sessionId && r.kind === kind);
  }

  /** Spawn-time mode of the room's live process, if one is running. */
  liveMode(id: string): RoomPermissionMode | undefined {
    const agent = this.agents.get(id);
    return agent ? this.agentModes.get(agent) : undefined;
  }

  /**
   * Why the room cannot change its process now. A mode change stops the
   * process, so it must not interrupt queued/active turns, a pending tool
   * approval or AskUserQuestion, or a decision that already left the approval
   * bridge but has not been consumed here yet (its entry stays in the pending
   * maps until respondApproval consumes it).
   */
  roomBusyReason(id: string): RoomBusyReason | undefined {
    const busy = this.executionBusyReason(id);
    if (busy) return busy;
    // A Host-held turn was submitted for the current mode. Changing the mode
    // underneath it would run it with permissions it was not queued under.
    return this.hostTurnHooks.hasPendingTurns?.(id) ? "queued" : undefined;
  }

  /**
   * The room's own execution state, independent of any Host-held pending
   * turns: an active or queued CLI input (Codex: a live turn child), a mode
   * handoff, or an unanswered approval. A Host scheduler waits on this.
   */
  private executionBusyReason(id: string): RoomBusyReason | undefined {
    if (this.transitions.has(id)) return "switching";
    if (this.deferredEmitRooms.has(id) || this.pendingTurns.has(id)) return "turn";
    const agent = this.agents.get(id);
    if (agent && (agent.isBusy ? agent.isBusy() : (this.turnCounts.get(id) ?? 0) > 0))
      return "turn";
    const prefix = `${id}:`;
    for (const key of this.pendingAskUser.keys()) if (key.startsWith(prefix)) return "approval";
    for (const key of this.pendingApprovalInputs.keys())
      if (key.startsWith(prefix)) return "approval";
    return undefined;
  }

  /**
   * True while a new input must not be handed to the room: it is executing
   * or awaiting an approval, switching modes, or a retired process may still
   * write. Host pending turns are deliberately not counted here.
   */
  isExecutionBusy(id: string): boolean {
    return this.executionBusyReason(id) !== undefined || this.retiring.has(id);
  }

  /** Mode a new input would run under: the live process mode, else the stored one. */
  effectiveMode(id: string): RoomPermissionMode | undefined {
    return this.liveMode(id) ?? this.getRoom(id)?.permissionMode;
  }

  /**
   * Host pending-turn integration, installed once by the Host composition.
   * `hasPendingTurns` blocks every mode change; `beforeClose` runs before an
   * explicit close signals the process, so pending turns pause first.
   */
  setHostTurnHooks(hooks: {
    hasPendingTurns?: (roomId: string) => boolean;
    beforeClose?: (roomId: string) => void;
  }): void {
    this.hostTurnHooks = hooks;
  }

  /**
   * Plan opening an external session's room under `mode` without changing
   * anything. Throws for a cwd that differs from the room's bound directory,
   * an occupied external session, or a busy room whose mode would change.
   *
   * Without `mode` the session continues as it last ran: a running process
   * keeps its mode; otherwise `inheritedMode` (the mode the CLI last ran this
   * session in) applies, else the room's stored mode, else default.
   */
  planSessionOpen(input: {
    roomId?: string;
    modelKey?: string | null;
    sessionId: string;
    cwd: string;
    kind: RoomKind;
    mode?: RoomPermissionMode;
    inheritedMode?: RoomPermissionMode;
    /** See RoomSessionOpenPlan.view. Not combinable with a model change. */
    view?: boolean;
  }): RoomSessionOpenPlan {
    const { sessionId, kind } = input;
    const view = input.view === true;
    let mode = input.mode ?? input.inheritedMode ?? "default";
    if (view && input.modelKey !== undefined) throw new Error("查看 CLI 会话时不能切换模型。");
    if (
      input.modelKey !== undefined &&
      input.modelKey !== null &&
      !validRoomModelKey(input.modelKey, kind)
    )
      throw new Error("invalid CLI model key");
    if (typeof sessionId !== "string" || !sessionId) throw new Error("CLI session id is required");
    this.opts.assertExternalSessionAvailable?.(sessionId, kind);
    const cwd = canonicalDirectory(input.cwd);
    const existing = this.findSessionRoom(sessionId, kind);
    if (
      (input.roomId && existing?.id !== input.roomId) ||
      (input.modelKey !== undefined && !input.roomId)
    )
      throw new RoomStateChangedError("CLI 会话与目标房间不匹配，模型未更改。");
    if (!existing) {
      return {
        roomId: this.mintRoomId(),
        created: true,
        sessionId,
        cwd,
        kind,
        toMode: mode,
        change: true,
        live: false,
        observing: false,
        view,
        revision: 0,
      };
    }
    // The approval and the process must name the same directory.
    if (canonicalDirectory(existing.cwd) !== cwd)
      throw new Error("该 CLI 会话已绑定到另一个目录，不能在当前目录打开。");
    const liveMode = this.liveMode(existing.id);
    const observing = existing.linkedSessionMode === "observe-only";
    // No mode asked for: a running process keeps its mode; otherwise the mode
    // the CLI last ran the session in (it may have run elsewhere since), else
    // the room's stored one.
    if (input.mode === undefined)
      mode = liveMode ?? input.inheritedMode ?? existing.permissionMode;
    // A model-only request must never apply an old client's permission snapshot.
    if (input.modelKey !== undefined) {
      if (observing) throw new Error("此 CLI 会话仅供查看，无法切换模型。");
      mode = liveMode ?? existing.permissionMode;
    }
    // Viewing never replaces a running process: it adopts the live mode.
    if (view && liveMode !== undefined) mode = liveMode;
    const toModelKey =
      input.modelKey === undefined ? existing.modelKey : (input.modelKey ?? undefined);
    const change =
      !observing &&
      !(view && liveMode !== undefined) &&
      (existing.permissionMode !== mode ||
        (liveMode !== undefined && liveMode !== mode) ||
        existing.modelKey !== toModelKey);
    if (this.transitions.has(existing.id)) throw new RoomBusyError("switching");
    // Refused before any Host approval is asked for. settleSessionRoom()
    // re-probes the retired process, so a later attempt succeeds once it exits.
    if (!observing && this.retiring.has(existing.id)) throw new RoomBusyError("retiring");
    if (change) {
      const busy = this.roomBusyReason(existing.id);
      if (busy) throw new RoomBusyError(busy);
    }
    return {
      roomId: existing.id,
      created: false,
      sessionId,
      cwd,
      kind,
      fromMode: liveMode ?? existing.permissionMode,
      toMode: mode,
      toModelKey,
      change,
      live: liveMode !== undefined,
      observing,
      view,
      revision: this.roomRevision(existing.id),
    };
  }

  /**
   * Apply a plan from planSessionOpen. `authorize` runs before anything is
   * changed and again right before the replacement process is created; a
   * throw leaves metadata untouched (or restores it) and never starts a CLI.
   * `revalidate` re-checks asynchronous Host facts after every wait for a
   * retired process, before that final `authorize`, while the room's handoff
   * is still owned by this call.
   */
  async applySessionOpen(
    plan: RoomSessionOpenPlan,
    options: { authorize?: () => void; revalidate?: () => Promise<void> } = {},
  ): Promise<RoomSessionOpenResult> {
    const authorize = (): void => options.authorize?.();
    if (plan.created) {
      if (this.findSessionRoom(plan.sessionId, plan.kind) || this.getRoom(plan.roomId))
        throw new RoomStateChangedError();
      authorize();
      this.opts.assertExternalSessionAvailable?.(plan.sessionId, plan.kind);
      this.createRoomWithId(plan.roomId, {
        cwd: plan.cwd,
        kind: plan.kind,
        permissionMode: plan.toMode,
        modelKey: plan.toModelKey,
        claudeSessionId: plan.sessionId,
      });
      this.bumpRevision(plan.roomId);
      if (plan.view)
        return {
          roomId: plan.roomId,
          status: "idle",
          mode: plan.toMode,
          modelKey: plan.toModelKey,
          changed: true,
        };
      try {
        const status = await this.startAgent(plan.roomId);
        return {
          roomId: plan.roomId,
          status,
          mode: plan.toMode,
          modelKey: plan.toModelKey,
          changed: true,
        };
      } catch (error) {
        // The room now exists but nothing runs in it; every view must see that.
        this.notifyRoomState(plan.roomId);
        throw error;
      }
    }
    // Plans are checked against the retired-process fence again after it had a
    // chance to be proven gone; an unproven process still refuses the start.
    // No await (and so no gap) unless a retired process is actually fenced.
    if (this.transitions.has(plan.roomId)) throw new RoomBusyError("switching");
    if (this.retiring.has(plan.roomId)) {
      if (!(await this.settleRetiring(plan.roomId))) throw new RoomBusyError("retiring");
      await options.revalidate?.();
    }
    const meta = this.getRoom(plan.roomId);
    if (
      !meta ||
      meta.claudeSessionId !== plan.sessionId ||
      meta.kind !== plan.kind ||
      canonicalDirectory(meta.cwd) !== plan.cwd ||
      this.roomRevision(plan.roomId) !== plan.revision
    )
      throw new RoomStateChangedError();
    if (plan.observing) {
      authorize();
      return {
        roomId: plan.roomId,
        status: "observing",
        mode: meta.permissionMode,
        modelKey: meta.modelKey,
        changed: false,
      };
    }
    if (plan.view && (!plan.change || !this.agents.has(plan.roomId))) {
      if (this.transitions.has(plan.roomId)) throw new RoomBusyError("switching");
      authorize();
      if (plan.change) {
        // Dormant room, new mode: metadata only. The next start uses it.
        this.writeRoomMeta(plan.roomId, { ...meta, permissionMode: plan.toMode });
        this.bumpRevision(plan.roomId);
      }
      return {
        roomId: plan.roomId,
        status: this.agents.has(plan.roomId) ? "running" : "idle",
        mode: plan.toMode,
        modelKey: meta.modelKey,
        changed: plan.change,
      };
    }
    if (!plan.change) {
      if (this.transitions.has(plan.roomId)) throw new RoomBusyError("switching");
      authorize();
      // Reuses a live process untouched; starts a dormant one in its own mode.
      const status = await this.startAgent(plan.roomId);
      return {
        roomId: plan.roomId,
        status,
        mode: meta.permissionMode,
        modelKey: meta.modelKey,
        changed: false,
      };
    }
    const status = await this.transitionRoom(plan.roomId, {
      toMode: plan.toMode,
      expectedMode: meta.permissionMode,
      patch: { modelKey: plan.toModelKey },
      authorize,
      ...(options.revalidate ? { revalidate: options.revalidate } : {}),
    });
    return {
      roomId: plan.roomId,
      status,
      mode: plan.toMode,
      modelKey: plan.toModelKey,
      changed: true,
    };
  }

  /**
   * Open (or create) the room bound to an external session id, deduping by
   * that id so a given session maps to exactly one room. A different mode is
   * applied by a guarded process handoff. Hosts that must authorize a mode
   * use planSessionOpen/applySessionOpen directly.
   */
  async openForSession(
    claudeSessionId: string,
    cwd: string,
    mode: RoomPermissionMode,
    kind: RoomKind = "claude-code",
  ): Promise<{
    roomId: string;
    status: RoomSessionOpenResult["status"];
    mode: RoomPermissionMode;
  }> {
    // Inline (not settleSessionRoom) so an unfenced room adds no await gap.
    const existing = this.findSessionRoom(claudeSessionId, kind);
    if (existing && this.retiring.has(existing.id) && !this.transitions.has(existing.id))
      await this.settleRetiring(existing.id);
    const plan = this.planSessionOpen({ sessionId: claudeSessionId, cwd, kind, mode });
    const result = await this.applySessionOpen(plan);
    return { roomId: result.roomId, status: result.status, mode: result.mode };
  }

  /**
   * Re-probe a retired process of the session's room (see `retiring`), so a
   * plan made right afterwards is refused only while that process is really
   * still alive. Never starts anything.
   */
  async settleSessionRoom(sessionId: string, kind: RoomKind): Promise<void> {
    const room = this.findSessionRoom(sessionId, kind);
    // A handoff in progress owns its retired process; the plan reports it busy.
    if (room && this.retiring.has(room.id) && !this.transitions.has(room.id))
      await this.settleRetiring(room.id);
  }

  /** Resolves true once no retired process of the room can still be alive. */
  private settleRetiring(id: string): Promise<boolean> {
    const agent = this.retiring.get(id);
    if (!agent) return Promise.resolve(true);
    const inFlight = this.retiringProbes.get(id);
    if (inFlight) return inFlight;
    const probe: Promise<boolean> = this.probeRetired(id, agent).finally(() => {
      if (this.retiringProbes.get(id) === probe) this.retiringProbes.delete(id);
    });
    this.retiringProbes.set(id, probe);
    return probe;
  }

  private async probeRetired(id: string, agent: RoomAgent): Promise<boolean> {
    let exited: boolean;
    try {
      if (agent.stopAndWait) {
        exited = await agent.stopAndWait(this.opts.processExitTimeoutMs ?? 5_000);
      } else {
        agent.stop();
        exited = true;
      }
    } catch {
      exited = false;
    }
    if (exited && this.retiring.get(id) === agent) {
      this.retiring.delete(id);
      // The shared probe owns publication, so concurrent waiters notify once.
      if (!this.transitions.has(id)) this.notifyRoomState(id);
    }
    return !this.retiring.has(id);
  }

  /** Synchronous entry points cannot wait: refuse, and re-probe in the
   * background so the next attempt succeeds once the process is gone. */
  private assertNotRetiring(id: string): void {
    if (!this.retiring.has(id)) return;
    this.watchRetired(id);
    throw new RoomBusyError("retiring");
  }

  /** Request an exit probe; the shared probe publishes a proven exit once.
   * A handoff that still owns the room reports its own outcome. */
  private watchRetired(id: string): void {
    void this.settleRetiring(id);
  }

  private notifyRoomState(id: string): void {
    try {
      this.opts.onRoomStateChanged?.(id);
    } catch {
      // A Host broadcast failure must not change the room's outcome.
    }
  }

  /**
   * Replace a room's process with one in `toMode`. permissionMode is a
   * spawn-time CLI argument (`--permission-mode` / codex sandbox flags), so a
   * live process cannot change it. Order matters:
   *  1. refuse a busy room, before touching anything;
   *  2. detach the old process, so its late output/exit belongs to nobody, and
   *     wait (bounded) until it has really exited — never two writers;
   *  3. re-authorize, then persist the mode and start the replacement;
   *  4. on any failure restore the previous mode. The old process is already
   *     gone at that point, so the room reports not running instead of
   *     pretending the old state came back, and every view is told so.
   * The detached process stays in `retiring` until its exit is proven: a
   * timeout, close() or cancellation ends this operation but not the fence.
   * Transcript followers are not ended: the external session continues.
   */
  private async transitionRoom(
    id: string,
    input: {
      toMode: RoomPermissionMode;
      expectedMode: RoomPermissionMode;
      authorize: () => void;
      /** Async Host re-checks after the old process exited (token held). */
      revalidate?: () => Promise<void>;
      patch?: Partial<Pick<RoomMeta, "cwd" | "linkedSessionMode" | "modelKey">>;
    },
  ): Promise<RoomOpenStatus> {
    const busy = this.roomBusyReason(id);
    if (busy) throw new RoomBusyError(busy);
    if (this.retiring.has(id)) throw new RoomBusyError("retiring");
    // A background task writing this external session refuses the switch
    // before the live process is touched, not after it has been stopped.
    const before = this.getRoom(id);
    if (before?.claudeSessionId)
      this.opts.assertExternalSessionAvailable?.(before.claudeSessionId, before.kind);
    input.authorize();
    const token = Symbol(id);
    this.transitions.set(id, token);
    this.bumpRevision(id);
    let snapshot: RoomMeta | undefined;
    let metadataWritten = false;
    /** False only while the detached process may still be alive. */
    let oldProcessGone = true;
    let failed = false;
    try {
      const agent = this.agents.get(id);
      if (agent) {
        // Fence first: from here until its exit is proven nothing may start.
        this.retiring.set(id, agent);
        oldProcessGone = false;
        this.agents.delete(id);
        this.turnCounts.delete(id);
        this.modelTraces.get(id)?.finish("cancelled");
        this.modelTraces.delete(id);
        this.pendingTranscriptUserEchoes.delete(id);
        oldProcessGone = await this.settleRetiring(id);
        if (!oldProcessGone)
          throw new Error(
            "旧 CLI 进程未能在时限内退出；为避免两个进程同时写入同一会话，没有启动新模式。",
          );
        // Facts proven before the wait may have changed during it. The token
        // still owns the room, so nothing else can start while this awaits.
        if (this.transitions.get(id) === token) await input.revalidate?.();
      }
      if (this.transitions.get(id) !== token)
        throw new RoomStateChangedError("CLI 会话已被关闭，权限模式切换已取消。");
      // The requester and its grant are re-checked right before the
      // replacement exists; a cancellation leaves the room really stopped.
      input.authorize();
      snapshot = this.getRoom(id);
      if (!snapshot || snapshot.permissionMode !== input.expectedMode)
        throw new RoomStateChangedError();
      this.writeRoomMeta(id, { ...snapshot, ...input.patch, permissionMode: input.toMode });
      metadataWritten = true;
      const status = await this.startAgent(id, token);
      if (status !== "running") throw new Error("新模式的 CLI 进程未能启动。");
      return status;
    } catch (error) {
      // A process that may still be alive is not reported as stopped; the
      // fence is re-probed and the room republished once it is proven gone.
      if (!oldProcessGone) this.watchRetired(id);
      if (metadataWritten && snapshot) {
        try {
          const current = this.getRoom(id);
          if (current)
            this.writeRoomMeta(id, {
              ...current,
              cwd: snapshot.cwd,
              permissionMode: snapshot.permissionMode,
              modelKey: snapshot.modelKey,
              linkedSessionMode: snapshot.linkedSessionMode,
            });
        } catch {
          // Surface the original failure; the room reports not running.
        }
      }
      failed = true;
      throw error;
    } finally {
      if (this.transitions.get(id) === token) this.transitions.delete(id);
      this.bumpRevision(id);
      // Only the requester receives the error; every other phone and Desktop
      // window learns the room's real (stopped, restored-mode) state here.
      if (failed && oldProcessGone) this.notifyRoomState(id);
    }
  }

  /** Start (or reuse) the room's agent and wait until a spawned process exists. */
  private async startAgent(id: string, transition?: symbol): Promise<RoomOpenStatus> {
    if (transition !== undefined && this.transitions.get(id) !== transition)
      throw new RoomStateChangedError("CLI 会话已被关闭，权限模式切换已取消。");
    if (transition === undefined && this.transitions.has(id)) throw new RoomBusyError("switching");
    const { status } = this.openAgent(id);
    if (status !== "running") return status;
    const agent = this.agents.get(id);
    if (!agent?.whenStarted) return status;
    try {
      await agent.whenStarted();
    } catch (error) {
      if (this.agents.get(id) === agent) {
        this.agents.delete(id);
        this.turnCounts.delete(id);
        try {
          agent.stop();
        } catch {
          // Preserve the spawn error.
        }
        this.bumpRevision(id);
      }
      throw new Error(
        `CLI 进程启动失败：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    return this.agents.get(id) === agent && agent.isRunning() ? "running" : "missing";
  }

  /** Bind an external CLI transcript to a room for observation only.
   *
   * This method never creates or starts a resident agent. The host must first
   * prove that an on-disk transcript exists for the exact kind + session id +
   * cwd tuple. A missing locator, missing transcript, or mismatched identity
   * fails closed before a room is created.
   */
  openLinkedSession(
    externalSessionId: string,
    cwd: string,
    kind: RoomKind,
  ): {
    roomId: string;
    status: "observing" | "running";
    mode: RoomPermissionMode;
    cwd: string;
  } {
    const target = this.requireLinkedSessionTarget({ externalSessionId, cwd, kind });
    const existing = this.listRooms().find(
      (room) => room.claudeSessionId === target.externalSessionId && room.kind === target.kind,
    );
    if (existing && resolve(existing.cwd) !== target.cwd) {
      throw new Error("linked session cwd does not match the existing room");
    }
    const isRunning = existing ? this.isOpen(existing.id) : false;
    let meta: RoomMeta;
    if (existing) {
      meta = {
        ...existing,
        cwd: target.cwd,
      };
      // Navigation must not turn an ordinary dormant room into a permanently
      // observe-only room. Existing linked rooms keep their boundary; ordinary
      // rooms are observed transiently and remain writable through the normal
      // open flow.
      if (meta.cwd !== existing.cwd) {
        this.writeRoomMeta(meta.id, meta);
      }
    } else {
      meta = this.createRoom({
        cwd: target.cwd,
        kind: target.kind,
        permissionMode: "default",
        claudeSessionId: target.externalSessionId,
        linkedSessionMode: "observe-only",
      });
    }
    const status = isRunning ? "running" : "observing";
    return { roomId: meta.id, status, mode: meta.permissionMode, cwd: meta.cwd };
  }

  /** Explicitly take control of a previously observed external CLI room.
   * This is the linked-session operation that may create/start an agent. The
   * external identity is revalidated at takeover time so stale links cannot
   * silently start a different session. */
  async takeOverLinkedSession(
    roomId: string,
    externalSessionId: string,
    cwd: string,
    kind: RoomKind,
    assertCurrent: () => void = () => {},
  ): Promise<{
    roomId: string;
    status: "running";
    mode: RoomPermissionMode;
    cwd: string;
  }> {
    assertCurrent();
    const target = this.requireLinkedSessionTarget({ externalSessionId, cwd, kind });
    this.opts.assertExternalSessionAvailable?.(target.externalSessionId, target.kind);
    if (this.transitions.has(roomId)) throw new RoomBusyError("switching");
    if (this.retiring.has(roomId) && !(await this.settleRetiring(roomId)))
      throw new RoomBusyError("retiring");
    const authorize = () => {
      assertCurrent();
      const next = this.requireLinkedSessionTarget({ externalSessionId, cwd, kind });
      if (next.cwd !== target.cwd) throw new RoomStateChangedError("CLI 会话目录已变更。");
      this.opts.assertExternalSessionAvailable?.(target.externalSessionId, target.kind);
    };
    authorize();
    const meta = this.getRoom(roomId);
    if (
      !meta ||
      meta.claudeSessionId !== target.externalSessionId ||
      meta.kind !== target.kind ||
      resolve(meta.cwd) !== target.cwd
    ) {
      throw new Error("linked session does not match the requested room");
    }
    if (this.transitions.has(roomId)) throw new RoomBusyError("switching");
    // Observe-only navigation never asks the user to approve a stored
    // permission mode. A prior bypassPermissions value must not be inherited
    // silently when takeover starts a new process.
    const patch = { cwd: target.cwd, linkedSessionMode: undefined };
    const liveMode = this.liveMode(roomId);
    let status: RoomOpenStatus;
    if (liveMode !== undefined && liveMode !== "default") {
      // Another view runs this session under a different mode. Replace that
      // process only when it is idle, and only after it has exited.
      status = await this.transitionRoom(roomId, {
        toMode: "default",
        expectedMode: meta.permissionMode,
        authorize,
        patch,
      });
    } else {
      this.writeRoomMeta(roomId, { ...meta, ...patch, permissionMode: "default" });
      this.bumpRevision(roomId);
      status = await this.startAgent(roomId);
    }
    if (status !== "running") {
      throw new Error("linked session room is unavailable");
    }
    return { roomId, status, mode: "default", cwd: target.cwd };
  }

  private requireLinkedSessionTarget(target: LinkedSessionTarget): LinkedSessionTarget {
    if (
      !target.externalSessionId.trim() ||
      !target.cwd.trim() ||
      (target.kind !== "claude-code" && target.kind !== "codex")
    ) {
      throw new Error("linked session id, cwd, and kind are required");
    }

    let resolvedTarget: LinkedSessionTarget | null | undefined;
    try {
      resolvedTarget = this.opts.resolveLinkedSession?.(target);
    } catch {
      throw new Error("linked session transcript is unavailable");
    }
    if (!resolvedTarget) {
      throw new Error("linked session transcript was not found for the requested session");
    }
    if (
      typeof resolvedTarget.externalSessionId !== "string" ||
      typeof resolvedTarget.cwd !== "string" ||
      resolvedTarget.externalSessionId !== target.externalSessionId ||
      resolvedTarget.kind !== target.kind ||
      resolve(resolvedTarget.cwd) !== resolve(target.cwd)
    ) {
      throw new Error("linked session transcript does not match the requested session");
    }
    return { ...target, cwd: resolve(resolvedTarget.cwd) };
  }

  /**
   * Forward a phone-side approval decision to the room's resident agent.
   * Returns false if the room has no live agent (or it can't take control
   * responses).
   */
  respondApproval(
    roomId: string,
    requestId: string,
    decision:
      | {
          behavior: "allow";
          updatedInput?: unknown;
          answer?: string;
          answers?: Record<string, string>;
        }
      | { behavior: "deny"; message: string },
  ): boolean {
    // Reap the stashed AskUser input FIRST, before the agent-existence check.
    // Otherwise, if the agent already exited, the early return below would skip
    // the delete and leak the pending entry (and the approval card would hang
    // until its timeout). Deleting up front is safe: a missing agent means the
    // request can no longer be answered anyway.
    const askKey = `${roomId}:${requestId}`;
    const hasPendingAsk = this.pendingAskUser.has(askKey);
    const pending = this.pendingAskUser.get(askKey);
    this.pendingAskUser.delete(askKey);
    const hasOriginalInput = this.pendingApprovalInputs.has(askKey);
    const originalInput = this.pendingApprovalInputs.get(askKey);
    this.pendingApprovalInputs.delete(askKey);

    // A control response consumes exactly one server-observed request. The
    // bridge can settle multiple waiters when a duplicate control ID arrives;
    // only the first settlement may reach the resident process. This also
    // rejects unsolicited and late replies after a room has been closed.
    if (!hasPendingAsk && !hasOriginalInput) return false;

    const agent = this.agents.get(roomId);
    if (!agent?.respondControl) return false;

    // AskUserQuestion: an "allow" carries the user's chosen answer string, which
    // main (the single source of truth) bakes into the `answers` record keyed by
    // question text — the only shape the CLI accepts. The raw input was stashed
    // on approval_request. Deny passes through (claude treats it as "did not
    // answer", same as the desktop CLI's own cancel).
    if (hasPendingAsk) {
      if (decision.behavior === "deny") {
        agent.respondControl(requestId, decision);
        return true;
      }
      // `answers` (keyed by question text) answers every question of a
      // multi-question request; the legacy single `answer` maps to the first.
      const prompt = askUserPrompt(pending);
      const answersByQuestion =
        decision.answers ?? (prompt ? { [prompt.question]: decision.answer ?? "" } : {});
      agent.respondControl(requestId, {
        behavior: "allow",
        updatedInput: buildAskUserUpdatedInput(pending, answersByQuestion),
      });
      return true;
    }

    if (decision.behavior === "allow" && hasOriginalInput) {
      const updatedInput =
        originalInput && typeof originalInput === "object" && !Array.isArray(originalInput)
          ? originalInput
          : {};
      agent.respondControl(requestId, { behavior: "allow", updatedInput });
    } else {
      agent.respondControl(requestId, decision);
    }
    return true;
  }

  /** Open a room: start its resident agent if not already running. Observe-only
   * linked rooms fail closed until takeOverLinkedSession clears the boundary. */
  open(id: string): { status: RoomOpenStatus } {
    // A mode handoff owns the room until its replacement process exists.
    if (this.transitions.has(id)) throw new RoomBusyError("switching");
    return this.openAgent(id);
  }

  private openAgent(id: string): { status: RoomOpenStatus } {
    const meta = this.getRoom(id);
    if (!meta) return { status: "missing" };
    if (meta.linkedSessionMode === "observe-only") return { status: "observing" };
    if (!this.agents.has(id)) {
      if (this.pendingTurns.has(id)) throw new RoomBusyError("retiring");
      // Every start path ends here: no second writer while a detached
      // process of this room may still be alive.
      this.assertNotRetiring(id);
      if (meta.claudeSessionId)
        this.opts.assertExternalSessionAvailable?.(meta.claudeSessionId, meta.kind);
      // Host policy, e.g. a stored bypassPermissions needs a live Host grant.
      this.opts.authorizeStart?.(meta);
      let agent: RoomAgent | undefined = undefined;
      agent = this.opts.createAgent(meta, (event) => {
        // stop() sends a signal; an old process can still drain output or emit
        // exit after the room has reopened. Only the current process owns its
        // transcript, pending approvals, and terminal lifecycle transition.
        if (agent && this.agents.get(id) === agent) this.onAgentEvent(id, event);
      });
      this.agents.set(id, agent);
      this.agentModes.set(agent, meta.permissionMode);
      this.turnCounts.delete(id);
      this.bumpRevision(id);
      try {
        agent.start();
      } catch (error) {
        if (this.agents.get(id) === agent) this.agents.delete(id);
        this.bumpRevision(id);
        this.clearPendingApprovals(id);
        try {
          agent.stop();
        } catch {
          // Preserve the original start error.
        }
        throw error;
      }
      // A start implementation may synchronously emit exit. Do not report a
      // running room after that callback already removed this exact agent.
      if (this.agents.get(id) !== agent || !agent.isRunning()) return { status: "missing" };
    }
    return { status: "running" };
  }

  private onAgentEvent(id: string, event: RoomAgentEvent, scoped = false): void {
    // Buffered while send() is deciding acceptance — replayed right after the
    // user turn is appended, so a synchronous agent reply cannot precede it.
    if (this.deferredEmitRooms.has(id)) {
      const queued = this.deferredEmits.get(id) ?? [];
      queued.push(event);
      this.deferredEmits.set(id, queued);
      return;
    }
    const agent = this.agents.get(id);
    if (event.type === "error" && "reason" in event && event.reason === "thread_occupied")
      this.occupied.add(id);
    else if (event.type === "text" || event.type === "exit") this.occupied.delete(id);
    if (agent && (event.type === "turn_end" || event.type === "exit")) this.codexInput.delete(agent);
    // Turn accounting must see every event, including the turn_end that the
    // transcript-follow filter below hides from the stdout mirror.
    if (event.type === "turn_end" || (!scoped && event.type === "error" && agent && this.codexInput.has(agent))) {
      const remaining = (this.turnCounts.get(id) ?? 0) - 1;
      if (remaining > 0) this.turnCounts.set(id, remaining);
      else this.turnCounts.delete(id);
    } else if (event.type === "exit") {
      this.turnCounts.delete(id);
      this.bumpRevision(id);
    }
    const trace = this.modelTraces.get(id);
    trace?.observe(event);
    if (trace?.ended) this.modelTraces.delete(id);
    if (
      !scoped &&
      this.transcriptFollowedRooms.has(id) &&
      (event.type === "text" ||
        event.type === "tool" ||
        event.type === "tool_result" ||
        event.type === "turn_end")
    ) {
      return;
    }
    switch (event.type) {
      case "status":
        this.append(id, { from: "system", type: "status", text: event.text });
        break;
      case "text":
        this.append(id, { from: "agent", type: "text", text: event.text });
        break;
      case "tool":
        this.append(id, {
          from: "agent",
          type: "tool",
          tool: event.tool,
          summary: event.summary,
          toolId: event.id,
          args: event.input,
        });
        break;
      case "tool_result": {
        const detail =
          event.detail && this.itemDetails.record(id, event.id, event.detail, event.summary);
        this.append(id, {
          from: "agent",
          type: "tool_result",
          summary: event.summary,
          isError: event.isError,
          toolId: event.id,
          ...(detail ? { detail } : {}),
        });
        break;
      }
      case "turn_end":
        this.append(id, { from: "agent", type: "turn_end", reason: event.reason });
        break;
      case "error": {
        const input = agent && this.codexInput.get(agent);
        if (agent && !scoped) this.codexInput.delete(agent);
        if ("reason" in event && event.reason === "thread_occupied") {
          const inputId = input?.clientMessageId;
          const safeInputId = inputId && /^[a-zA-Z0-9_-]{1,128}$/.test(inputId) ? inputId : undefined;
          const reference = input
            ? `
输入 #${input.seq}${safeInputId ? ` · ${safeInputId}` : ""}`
            : "";
          this.append(id, {
            from: "system",
            type: "error",
            reason: event.reason,
            text: event.error,
            // Only the original user row carries receipt fields.
            summary: event.diagnostic.slice(0, 240) + reference,
          });
        } else this.append(id, { from: "system", type: "error", text: event.error });
        break;
      }
      case "approval_request": {
        // Skill routes through can_use_tool only to deliver its args (nothing to
        // ask the user), and emits the request even under bypassPermissions —
        // auto-allow it, echoing the input back, rather than show a dead-end
        // card.
        if (AUTO_ALLOW_TOOLS.has(event.toolName)) {
          this.agents
            .get(id)
            ?.respondControl?.(event.requestId, { behavior: "allow", updatedInput: event.input });
          break;
        }
        // AskUserQuestion is NOT a permission gate — it needs the user's actual
        // choice. Parse the options (askUser) so the UI shows a choice card, and
        // stash the raw input so respondApproval can bake the answer into the
        // `answers` record the CLI requires. Auto-allowing the unanswered input
        // is what made claude report "The user did not answer the questions".
        if (event.toolName === "AskUserQuestion") {
          const prompt = askUserPrompt(event.input);
          if (prompt) {
            const questions = askUserQuestions(event.input);
            const askUser = questions.length > 1 ? { ...prompt, questions } : prompt;
            this.pendingAskUser.set(`${id}:${event.requestId}`, event.input);
            this.append(id, {
              from: "agent",
              type: "approval",
              tool: event.toolName,
              summary: askUser.question,
            });
            this.opts.onApprovalRequest?.(id, { ...event, askUser });
            break;
          }
          // Malformed AskUser (no questions) → auto-allow so the turn isn't
          // wedged forever waiting on an answer that can't be collected.
          this.agents
            .get(id)
            ?.respondControl?.(event.requestId, { behavior: "allow", updatedInput: event.input });
          break;
        }
        // Record the pending approval BEFORE the message is published: anything
        // reacting to it (e.g. a Host scheduler) must already see the room busy.
        const approvalKey = `${id}:${event.requestId}`;
        this.pendingApprovalInputs.set(approvalKey, event.input);
        try {
          this.append(id, {
            from: "agent",
            type: "approval",
            tool: event.toolName,
            summary: event.description ?? "",
          });
        } catch (error) {
          this.pendingApprovalInputs.delete(approvalKey);
          throw error;
        }
        this.opts.onApprovalRequest?.(id, event);
        break;
      }
      case "exit":
        this.agents.delete(id);
        this.clearPendingApprovals(id);
        // Let the transcript follower synchronously drain final file bytes
        // before appending the terminal marker. Otherwise an exit that beats
        // watchFile's poll can drop the last assistant line or place it after
        // agent_exit in the room stream.
        this.opts.onRoomEnded?.(id);
        this.turnStreams.delete(id);
        this.append(id, {
          from: "system",
          type: "agent_exit",
          reason: String(event.code ?? event.signal ?? ""),
        });
        break;
    }
  }

  /** Prepare cold receipts outside the synchronous send path; concurrent intents share one scan. */
  async prepareInputReceipts(id: string): Promise<void> {
    if (this.inputReceipts.has(id)) {
      this.currentInputReceipts(id);
      return;
    }
    const pending = this.preparingInputReceipts.get(id);
    if (pending) return pending;
    const work = this.buildInputReceipts(id).finally(() => {
      if (this.preparingInputReceipts.get(id) === work) this.preparingInputReceipts.delete(id);
    });
    this.preparingInputReceipts.set(id, work);
    return work;
  }

  private async buildInputReceipts(id: string): Promise<void> {
    if (this.failedWrites.has(id)) throw new Error("room persistence failed");
    const path = this.msgPath(id);
    const intents = new Map<string, string>();
    const proof = existsSync(path)
      ? await scanRoomHistoryAsync(path, parseRoomMessage, (message) => {
          if (!message.clientMessageId) return;
          if (!message.clientDeviceId || !message.clientIntentHash)
            throw new Error("room input receipt is incomplete");
          const key = JSON.stringify([message.clientDeviceId, message.clientMessageId]);
          const previous = intents.get(key);
          if (previous && previous !== message.clientIntentHash)
            throw new Error("conflicting room input receipts");
          intents.set(key, message.clientIntentHash);
        })
      : { sequence: 0, stamp: "" };
    if ((existsSync(path) ? this.messageStamp(id) : "") !== proof.stamp)
      throw new Error("room input history changed; reload before retrying");
    this.inputReceipts.set(id, { stamp: proof.stamp, intents });
    // Avoid a second synchronous history scan when the cold Room first appends.
    if (proof.stamp && !this.lastSeqByRoom.has(id)) {
      this.lastSeqByRoom.set(id, proof.sequence);
      this.messageStampByRoom.set(id, proof.stamp);
    }
  }

  private currentInputReceipts(id: string) {
    const cached = this.inputReceipts.get(id);
    if (!cached) throw new Error("room input receipts must be prepared before send");
    const path = this.msgPath(id);
    if (cached.stamp !== (existsSync(path) ? this.messageStamp(id) : ""))
      throw new Error("room input history changed; reload before retrying");
    return cached;
  }

  /** A replay never opens a new CLI, reclaims an attachment, or reuses a changed intent. */
  hasAcceptedInput(id: string, receipt: RoomInputReceipt): boolean {
    if (
      !receipt.clientMessageId ||
      receipt.clientMessageId.length > 200 ||
      !receipt.clientDeviceId ||
      receipt.clientDeviceId.length > 256 ||
      !/^[a-f0-9]{64}$/.test(receipt.clientIntentHash)
    )
      throw new Error("invalid room input receipt");
    if (this.failedWrites.has(id)) throw new Error("room persistence failed");
    const cached = this.currentInputReceipts(id);
    const known = cached.intents.get(
      JSON.stringify([receipt.clientDeviceId, receipt.clientMessageId]),
    );
    if (known && known !== receipt.clientIntentHash)
      throw new Error("同一输入的内容已改变，请核对草稿后作为新消息发送。");
    if (known === undefined) assertRoomInputAvailable(this.roomDir(id), receipt);
    return known !== undefined;
  }

  /** Recheck Codex ownership and permission for every input, including on an already open room. */
  assertInputOwnership(id: string): void {
    const room = this.getRoom(id);
    if (room?.kind !== "codex" || room.linkedSessionMode === "observe-only") return;
    this.opts.authorizeStart?.(room);
    if (room.claudeSessionId) this.opts.assertExternalSessionAvailable?.(room.claudeSessionId, room.kind);
    if (!this.isExecutionBusy(id)) this.opts.assertRoomWriterAvailable?.(room);
  }

  /**
   * Submit on the same room owner and receipt index as synchronous callers.
   * Existing receipt callers prepare the index before staging attachments.
   */
  async sendTurn(
    id: string,
    text: string,
    attachments: RoomAttachment[] = [],
    receipt?: RoomInputReceipt,
    authority: RoomTurnAuthority = {},
  ): Promise<boolean> {
    const active = this.pendingTurns.get(id);
    if (
      active &&
      receipt &&
      receipt.clientMessageId === active.receipt.clientMessageId &&
      receipt.clientDeviceId === active.receipt.clientDeviceId
    ) {
      // The in-flight decision owns this key, including its pending reservation.
      if (receipt.clientIntentHash !== active.receipt.clientIntentHash)
        throw new Error("同一输入的内容已改变，请核对草稿后作为新消息发送。");
      return active.result;
    }
    const meta = this.getRoom(id);
    if (!meta) return false;
    if (receipt && this.hasAcceptedInput(id, receipt)) return true;
    if (active) return false;
    if (this.opts.beforeTurn) {
      await this.opts.beforeTurn(meta);
      authority.assertCurrent?.();
      if (JSON.stringify(this.getRoom(id)) !== JSON.stringify(meta)) return false;
      if (receipt && this.hasAcceptedInput(id, receipt)) return true;
      if (this.pendingTurns.has(id)) return false;
    }
    const displayText = text.trim();
    if (!displayText && attachments.length === 0) return false;
    authority.assertCurrent?.();
    this.assertInputOwnership(id);
    if (this.open(id).status !== "running") return false;
    const agent = this.agents.get(id)!;
    if (!agent.submitTurn) return this.sendToResident(id, meta, agent, displayText, attachments, receipt);
    if (this.isExecutionBusy(id)) return false;

    const files = attachments.map((attachment) => ({ ...attachment }));
    const inputReceipt = receipt
      ? { ...receipt }
      : roomInputReceipt({ text, attachments: files }, randomUUID(), "desktop-room");
    const controller = new AbortController();
    const events = new RoomTurnEvents();
    let threadId = meta.claudeSessionId;
    let release: (() => void) | undefined;
    /** A thread confirmed before the accepted input committed; saved with it. */
    let confirmedThread: string | undefined;
    let committed = false;
    const matches = () => {
      const current = this.getRoom(id);
      return current?.createdAt === meta.createdAt &&
        current.kind === meta.kind && current.cwd === meta.cwd &&
        current.claudeSessionId === threadId && current.modelKey === meta.modelKey &&
        current.permissionMode === meta.permissionMode &&
        current.linkedSessionMode === meta.linkedSessionMode;
    };
    const assertCurrent = () => {
      controller.signal.throwIfAborted();
      authority.assertCurrent?.();
      if (this.agents.get(id) !== agent || !matches()) throw new RoomStateChangedError();
      this.opts.authorizeStart?.(meta);
    };
    let titleAnswer: string | undefined;
    let finishTitle: ((answer: string) => void) | undefined;
    const publish = (event: RoomAgentEvent) => {
      if (
        controller.signal.aborted ||
        this.agents.get(id) !== agent ||
        this.turnStreams.get(id) !== events
      )
        return;
      this.onAgentEvent(id, event, true);
      if (event.type === "turn_end" && event.reason === "completed" && titleAnswer)
        finishTitle?.(titleAnswer);
    };
    const context: RoomTurnContext = {
      titleAnswer: (answer) => { titleAnswer = answer; },
      signal: controller.signal,
      authorize: async () => {
        await authority.authorize?.();
        assertCurrent();
      },
      handoff: (confirmedThread) => {
        assertCurrent();
        if (release) throw new Error("Room turn already submitted");
        if (threadId && confirmedThread !== undefined && confirmedThread !== threadId)
          throw new RoomStateChangedError();
        if (!threadId && confirmedThread) {
          this.setRoomSessionId(id, confirmedThread);
          threadId = confirmedThread;
        }
        release = reserveRoomInput(this.roomDir(id), inputReceipt, syncRoomDirectory);
        this.turnStreams.set(id, events);
      },
      confirmThread: (thread) => {
        if (!release) throw new Error("Room turn not submitted");
        if (threadId !== undefined) {
          if (thread !== threadId) throw new RoomStateChangedError();
          return;
        }
        if (!committed) {
          // Pending input is not accepted input: hold the identity until it is.
          if (confirmedThread !== undefined && confirmedThread !== thread)
            throw new RoomStateChangedError();
          confirmedThread = thread;
          return;
        }
        if (this.agents.get(id) !== agent || !matches()) throw new RoomStateChangedError();
        this.setRoomSessionId(id, thread);
        threadId = thread;
      },
      emit: (event) => {
        if (release && !controller.signal.aborted && this.turnStreams.get(id) === events)
          events.emit(event);
      },
    };
    const result = Promise.resolve().then(async () => {
      let published = false;
      try {
        await this.prepareInputReceipts(id);
        assertCurrent();
        let delivery: RoomTurnDelivery;
        try {
          delivery = await agent.submitTurn!({
            text: displayText,
            clientMessageId: inputReceipt.clientMessageId,
            attachments: files,
          }, context);
        } catch (error) {
          if (release) throw new UncertainRoomInput();
          throw error;
        }
        if (delivery === "rejected") {
          release?.();
          return false;
        }
        if (delivery !== "accepted" || !release || !matches()) throw new UncertainRoomInput();
        try {
          if (this.agents.get(id) === agent) this.turnCounts.set(id, (this.turnCounts.get(id) ?? 0) + 1);
          this.recordAcceptedInput(id, meta, agent, displayText, displayText,
            roomAttachmentSummary(files, id), [], inputReceipt, true);
          release();
          committed = true;
          // matches() held above: this is still the generation that took the input.
          if (confirmedThread !== undefined) {
            this.setRoomSessionId(id, confirmedThread);
            threadId = confirmedThread;
          }
          this.pendingTurns.delete(id);
          finishTitle = this.opts.onTurnAccepted?.(
            meta,
            displayText,
            inputReceipt.clientMessageId,
            () => {
              if (!matches() || this.turnStreams.get(id) !== events || controller.signal.aborted)
                throw new RoomStateChangedError();
            },
          );
          events.accept(publish);
          published = true;
        } catch (error) {
          throw new RoomInputAcceptedError(error);
        }
        return true;
      } finally {
        if (this.pendingTurns.get(id)?.controller === controller) this.pendingTurns.delete(id);
        if (!published) events.abandon();
      }
    });
    this.pendingTurns.set(id, { receipt: inputReceipt, controller, result });
    return result;
  }

  /** Post a user message: persist it, ensure agent running, feed it. */
  send(
    id: string,
    text: string,
    attachments: RoomAttachment[] = [],
    receipt?: RoomInputReceipt,
  ): boolean {
    const meta = this.getRoom(id);
    if (!meta) return false;
    if (receipt && this.hasAcceptedInput(id, receipt)) return true;
    if (this.opts.beforeTurn) return false; // An asynchronous guard requires sendTurn.
    const displayText = text.trim();
    if (!displayText && attachments.length === 0) return false;
    this.assertInputOwnership(id);
    if (this.open(id).status !== "running") return false;
    const agent = this.agents.get(id);
    if (!agent || agent.submitTurn || this.pendingTurns.has(id)) return false;
    return this.sendToResident(id, meta, agent, displayText, attachments, receipt);
  }

  private sendToResident(
    id: string,
    meta: RoomMeta,
    agent: RoomAgent,
    displayText: string,
    attachments: RoomAttachment[],
    receipt?: RoomInputReceipt,
  ): boolean {
    const summaries = roomAttachmentSummary(attachments, id);
    const agentText = roomTurnText(displayText, attachments);
    // A resident may emit synchronously from send. Let its user row lead the reply.
    const finish = receipt
      ? reserveRoomInput(this.roomDir(id), receipt, syncRoomDirectory)
      : undefined;
    this.deferredEmitRooms.add(id);
    let accepted: boolean;
    try {
      accepted = agent.send(agentText);
      if (typeof accepted !== "boolean") {
        void Promise.resolve(accepted).catch(() => {});
        throw new UncertainRoomInput();
      }
    } catch (error) {
      this.deferredEmits.delete(id);
      if (error instanceof RoomWriterOccupiedError) {
        finish?.();
        throw error;
      }
      if (finish) throw new UncertainRoomInput();
      throw error;
    } finally {
      this.deferredEmitRooms.delete(id);
    }

    const buffered = this.deferredEmits.get(id) ?? [];
    this.deferredEmits.delete(id);

    if (!accepted) {
      // Rejected: nothing about this turn reaches history or the phone.
      finish?.();
      return false;
    }
    // Counted before the buffered events replay, so a synchronous turn_end
    // settles exactly this input.
    if (this.agents.get(id) === agent) this.turnCounts.set(id, (this.turnCounts.get(id) ?? 0) + 1);
    try {
      this.recordAcceptedInput(id, meta, agent, agentText, displayText, summaries, buffered, receipt);
      finish?.();
    } catch (error) {
      // The CLI already has this input. Reporting a plain failure would invite
      // a second submission of the same turn.
      throw new RoomInputAcceptedError(error);
    }
    return true;
  }

  private recordAcceptedInput(
    id: string,
    meta: RoomMeta,
    agent: RoomAgent,
    agentText: string,
    displayText: string,
    summaries: NonNullable<RoomMessage["attachments"]>,
    buffered: RoomAgentEvent[],
    receipt?: RoomInputReceipt,
    scoped = false,
  ): void {
    if (this.opts.modelTracing && this.agents.get(id) === agent) {
      try {
        let trace = this.modelTraces.get(id);
        if (!trace || trace.ended) {
          trace = createRoomModelTrace({
            storageDir: this.opts.modelTracing.storageDir,
            workspacePath: meta.cwd,
            roomId: id,
            kind: meta.kind,
            parameters: this.opts.modelTracing.parameters?.(meta),
          });
          this.modelTraces.set(id, trace);
        }
        trace.submit(agentText);
      } catch {
        // Observability cannot change an already accepted external submission.
      }
    }

    const user = this.append(id, {
      from: "user",
      type: "text",
      text: displayText,
      ...(receipt ?? {}),
      ...(summaries.length ? { attachments: summaries } : {}),
    });
    if (meta.kind === "codex") this.codexInput.set(agent, {
      seq: user.seq,
      clientMessageId: user.clientMessageId,
    });
    if (!scoped && this.transcriptFollowedRooms.has(id)) {
      const pending = this.pendingTranscriptUserEchoes.get(id) ?? [];
      pending.push({ text: displayText, ts: this.now() });
      this.pendingTranscriptUserEchoes.set(id, pending);
    }
    // Replay whatever the agent produced synchronously, now correctly ordered
    // after the user turn.
    for (const event of buffered) this.onAgentEvent(id, event);
  }

  close(id: string): void {
    // Stopping is the current turn only: Host-held turns pause BEFORE the
    // process is signalled, so the idle boundary cannot start the next one.
    try {
      this.hostTurnHooks.beforeClose?.(id);
    } catch {
      // Bookkeeping must never keep a process alive.
    }
    // An explicit close cancels a pending mode handoff: the handoff checks its
    // token before starting the replacement, so it can never reopen the room.
    // The retired-process fence is deliberately kept: until the old process is
    // proven gone, an immediate reopen or send is refused, not double-started.
    this.transitions.delete(id);
    this.pendingTurns.get(id)?.controller.abort();
    this.bumpRevision(id);
    // A room going quiet must record its REAL last activity, not the last
    // throttled write.
    this.flushLastActive(id);
    const agent = this.agents.get(id);
    this.modelTraces.get(id)?.finish("cancelled");
    this.modelTraces.delete(id);
    // stop() only signals: the process can outlive it by the SIGTERM grace
    // period. Fence the room before signalling so an immediate send/open/
    // reopen cannot start a second writer on the same external session. An
    // agent without stopAndWait() has no exit to wait for (stop() is its exit).
    const fenced = !!agent?.stopAndWait && !this.retiring.has(id);
    if (fenced) this.retiring.set(id, agent!);
    try {
      agent?.stop();
    } finally {
      if (!agent || this.agents.get(id) === agent) this.agents.delete(id);
      this.turnCounts.delete(id);
      this.clearPendingApprovals(id);
      this.pendingTranscriptUserEchoes.delete(id);
      this.deferredEmitRooms.delete(id);
      this.deferredEmits.delete(id);
      this.opts.onRoomEnded?.(id);
      this.turnStreams.delete(id);
      try {
        this.opts.onRoomClosed?.(id);
      } catch {
        // A Host bookkeeping failure must not keep the process alive.
      }
      // Prove the exit in the background; the room is republished once it is
      // gone. Until then isOpen() stays true and every start is refused.
      if (fenced) this.watchRetired(id);
    }
  }

  closeAll(): void {
    const ids = new Set([...this.agents.keys(), ...this.transcriptFollowedRooms]);
    let firstError: unknown;
    for (const turn of this.pendingTurns.values()) turn.controller.abort();
    for (const trace of this.modelTraces.values()) trace.finish("cancelled");
    this.modelTraces.clear();
    for (const agent of this.agents.values()) {
      try {
        agent.stop();
      } catch (error) {
        firstError ??= error;
      }
    }
    this.agents.clear();
    this.transitions.clear();
    this.turnCounts.clear();
    this.pendingAskUser.clear();
    this.pendingApprovalInputs.clear();
    this.pendingTranscriptUserEchoes.clear();
    this.deferredEmitRooms.clear();
    this.deferredEmits.clear();
    for (const id of ids) {
      try {
        this.opts.onRoomEnded?.(id);
      } catch (error) {
        firstError ??= error;
      }
    }
    this.transcriptFollowedRooms.clear();
    this.turnStreams.clear();
    if (firstError) throw firstError;
  }

  /** A logical room can start before an external session has been acquired. */
  hasConnectedThread(id: string, thread: string): boolean {
    const agent = this.agents.get(id);
    return !!agent?.isRunning() && agent.hasConnectedThread?.(thread) === true;
  }

  /** True while the room's process runs, or a retired one is not yet proven
   * gone (a view must not be told the room stopped while it may still write). */
  isOpen(id: string): boolean {
    return (this.agents.get(id)?.isRunning() ?? false) || this.retiring.has(id);
  }

  /**
   * Delete rooms whose last activity is older than maxAgeMs (idle-based GC,
   * replacing the removed one-shot /cc path's lack of cleanup). A room with a
   * currently running resident agent is NEVER reaped, regardless of age — only
   * truly dormant rooms (whole directory) are removed. Returns the ids deleted.
   */
  pruneStaleRooms(maxAgeMs: number): string[] {
    // Flush pending timestamps first: pruning reads lastActiveAt off disk, and a
    // throttled-but-unwritten value would make an active room look dormant.
    for (const id of [...this.pendingLastActive.keys()]) this.flushLastActive(id);
    const cutoff = this.now() - maxAgeMs;
    const removed: string[] = [];
    for (const meta of this.listRooms()) {
      if (meta.lastActiveAt > cutoff) continue;
      if (this.isOpen(meta.id) || this.transitions.has(meta.id) || this.pendingTurns.has(meta.id))
        continue; // never reap a live session
      rmSync(this.roomDir(meta.id), { recursive: true, force: true });
      this.agents.delete(meta.id);
      // Drop the cached seq with the files, so a room id that somehow comes back
      // re-derives its counter from disk instead of continuing a dead sequence.
      this.lastSeqByRoom.delete(meta.id);
      this.inputReceipts.delete(meta.id);
      removed.push(meta.id);
    }
    return removed;
  }
}
