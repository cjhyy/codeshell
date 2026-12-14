import {
  isContextEvent,
  readOutputJournal,
  sanitizeExternalChangedFilesProvenance,
  splitAttachmentReferences,
} from "@cjhyy/code-shell-core/internal";
/**
 * Read a persisted engine transcript (~/.code-shell/sessions/<id>/transcript.jsonl)
 * and convert it to an ordered list of FoldItems the renderer can replay
 * through its existing message reducer. Pure parse — no reducer here, so the
 * renderer stays the single source of message-folding logic.
 *
 * TranscriptEvent shape: packages/core/src/types.ts:84-90.
 * StreamEvent shapes:     packages/core/src/types.ts:241-271.
 */
import {
  SessionManager,
  sessionsRoot,
  type ContentBlock,
  type StreamEvent,
  type ToolResult,
  type TurnDiffSnapshot,
} from "@cjhyy/code-shell-core";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { FoldItem } from "../preload/types";
import { replayedGoalQuestionDetail, type GoalQuestionDetail } from "../shared/goal-questions.js";
import { externalRunTerminal } from "./external-runtime-receipt.js";

interface TranscriptEvent {
  id: string;
  type: string;
  timestamp?: number;
  turnNumber: number;
  data: Record<string, unknown>;
}

function readBlockingQuestion(data: Record<string, unknown>): ToolResult["question"] {
  if (data.toolName !== "AskUserQuestion" || !data.question || typeof data.question !== "object")
    return undefined;
  const { status, answer } = data.question as Record<string, unknown>;
  if (
    status === "answered" &&
    typeof answer === "string" &&
    answer.trim() &&
    answer === data.result
  )
    return { status, answer };
  if (status === "timed_out" || status === "cancelled" || status === "skipped") return { status };
  return undefined;
}

/** Persisted data is untrusted; reject malformed snapshots as a unit. */
function turnDiffFromData(data: Record<string, unknown>): TurnDiffSnapshot | undefined {
  if (
    typeof data.turnId !== "string" ||
    !data.turnId ||
    typeof data.cwd !== "string" ||
    !data.cwd ||
    typeof data.complete !== "boolean" ||
    (data.capturedAt !== undefined &&
      (typeof data.capturedAt !== "number" ||
        !Number.isFinite(data.capturedAt) ||
        data.capturedAt < 0)) ||
    !Array.isArray(data.files) ||
    !Array.isArray(data.trackedPaths) ||
    !Array.isArray(data.toolCallIds) ||
    !Array.isArray(data.omissions) ||
    data.files.length > 2048 ||
    data.trackedPaths.length > 2048 ||
    data.toolCallIds.length > 100000 ||
    data.omissions.length > 2048 ||
    !data.trackedPaths.every((value) => typeof value === "string" && value.length > 0) ||
    !data.toolCallIds.every((value) => typeof value === "string" && value.length > 0)
  )
    return undefined;
  const validCount = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (
    !data.files.every(
      (file) =>
        !!file &&
        typeof file === "object" &&
        typeof file.path === "string" &&
        file.path.length > 0 &&
        ["added", "modified", "deleted"].includes(file.status) &&
        typeof file.diff === "string" &&
        validCount(file.added) &&
        validCount(file.removed),
    ) ||
    !data.omissions.every(
      (omission) =>
        !!omission &&
        typeof omission === "object" &&
        typeof omission.path === "string" &&
        typeof omission.reason === "string",
    )
  )
    return undefined;
  return {
    turnId: data.turnId,
    cwd: data.cwd,
    complete: data.complete,
    ...(typeof data.capturedAt === "number" ? { capturedAt: data.capturedAt } : {}),
    files: data.files.map(({ path, status, diff, added, removed }) => ({
      path,
      status,
      diff,
      added,
      removed,
    })),
    trackedPaths: data.trackedPaths,
    toolCallIds: data.toolCallIds,
    omissions: data.omissions.map(({ path, reason }) => ({ path, reason })),
  };
}

interface ContentBlockLike {
  type?: string;
  text?: string;
}

type TodoStatus = "pending" | "in_progress" | "completed";
interface TaskInfoLike {
  id: string;
  subject: string;
  activeForm: string;
  status: TodoStatus;
}

const SAFE_ID = /^[A-Za-z0-9_.-]+$/;
const MAX_SESSION_ID_LENGTH = 128;
const MAX_FOLDED_TRANSCRIPT_SCAN_BYTES = 128 * 1024 * 1024;
export const DEFAULT_TRANSCRIPT_PAGE_BYTES = 512 * 1024;
export const MAX_TRANSCRIPT_PAGE_BYTES = MAX_FOLDED_TRANSCRIPT_SCAN_BYTES;
const MAX_SUBAGENT_TRANSCRIPT_SCAN_BYTES = 32 * 1024 * 1024;
const MAX_SUBAGENT_STATE_BYTES = 2 * 1024 * 1024;
const MAX_FOLD_ITEMS = 100_000;
const MAX_ENRICHED_SUBAGENTS = 1_000;
const MAX_SUBAGENT_RESULT_CHARS = 2 * 1024 * 1024;
// Child details are part of one parent hydration response. Bound their total
// size as well as each individual read, even for a transcript with many agents.
const MAX_SUBAGENT_ENRICHMENT_BYTES = 64 * 1024 * 1024;
const MAX_SUBAGENT_DETAIL_ITEMS = 100_000;

function finiteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Goal wait/accounting fields of a persisted goal_progress, dropped when malformed. */
function goalProgressReplayFields(d: Record<string, unknown>): {
  waiting?: {
    kind: "background_work";
    sinceMs: number;
    tasks?: Array<{ kind: string; label: string; id?: string }>;
  };
  progress?: { rounds: number; activeMs: number; atMs: number };
  waitingForUserDetail?: GoalQuestionDetail;
} {
  const out: ReturnType<typeof goalProgressReplayFields> = {};
  const detail = replayedGoalQuestionDetail(d.waitingForUser, d.waitingForUserDetail);
  if (detail) out.waitingForUserDetail = detail;
  const waiting = d.waiting as Record<string, unknown> | undefined;
  if (waiting && typeof waiting === "object" && finiteNonNegative(waiting.sinceMs)) {
    const tasks = Array.isArray(waiting.tasks)
      ? waiting.tasks.flatMap((task) => {
          if (!task || typeof task.kind !== "string" || typeof task.label !== "string") return [];
          const id =
            typeof task.id === "string" && task.id.length > 0 && task.id.length <= 256
              ? task.id
              : undefined;
          return [{ kind: task.kind, label: task.label, ...(id ? { id } : {}) }];
        })
      : [];
    out.waiting = {
      kind: "background_work",
      sinceMs: waiting.sinceMs,
      ...(tasks.length > 0 ? { tasks } : {}),
    };
  }
  const progress = d.progress as Record<string, unknown> | undefined;
  if (
    progress &&
    typeof progress === "object" &&
    finiteNonNegative(progress.rounds) &&
    finiteNonNegative(progress.activeMs) &&
    finiteNonNegative(progress.atMs)
  ) {
    out.progress = { rounds: progress.rounds, activeMs: progress.activeMs, atMs: progress.atMs };
  }
  return out;
}

function isSafeSessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_SESSION_ID_LENGTH &&
    value !== "." &&
    value !== ".." &&
    SAFE_ID.test(value)
  );
}

async function readBoundedFile(file: string, maxBytes: number): Promise<string> {
  const handle = await fs.open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw new Error("file exceeds the size limit");
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let total = 0;
    while (total < buffer.byteLength) {
      const { bytesRead } = await handle.read(buffer, total, buffer.byteLength - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > maxBytes) throw new Error("file exceeds the size limit");
    return buffer.subarray(0, total).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function readTailWindow(
  file: string,
  maxBytes: number,
): Promise<{ text: string; loadedBytes: number; hasMore: boolean }> {
  const handle = await fs.open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("not a regular file");
    const length = Math.min(stat.size, maxBytes);
    const start = stat.size - length;
    const buffer = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
      const { bytesRead } = await handle.read(buffer, total, length - total, start + total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    let window = buffer.subarray(0, total);
    if (start > 0) {
      const newline = window.indexOf(0x0a);
      if (newline < 0) return { text: "", loadedBytes: length, hasMore: true };
      window = window.subarray(newline + 1);
    }
    return {
      text: window.toString("utf8"),
      loadedBytes: length,
      hasMore: start > 0,
    };
  } finally {
    await handle.close();
  }
}

interface TranscriptSource {
  file: string;
  format: "jsonl" | "json";
}

/** Modern directories are authoritative even when their transcript is absent. */
async function resolveTranscriptSource(
  sessionId: string,
  baseDir: string,
): Promise<TranscriptSource | null> {
  const directory = path.join(baseDir, sessionId);
  try {
    const info = await fs.lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) return null;
    const file = path.join(directory, "transcript.jsonl");
    try {
      const transcript = await fs.lstat(file);
      return transcript.isFile() && !transcript.isSymbolicLink() ? { file, format: "jsonl" } : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const format of ["jsonl", "json"] as const) {
    const file = path.join(baseDir, `${sessionId}.${format}`);
    try {
      const info = await fs.lstat(file);
      // Fail closed instead of falling through to another stale copy.
      return info.isFile() && !info.isSymbolicLink() ? { file, format } : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return null;
}

async function readTranscriptWindow(source: TranscriptSource, maxBytes: number) {
  if (source.format === "jsonl") return readTailWindow(source.file, maxBytes);
  // TUI /export json writes a TranscriptEvent[] array. Arrays cannot be
  // parsed from a file suffix: validate the hard size limit before reading,
  // then page a normalized JSONL view through the same folding contract.
  const text = await readBoundedFile(source.file, MAX_FOLDED_TRANSCRIPT_SCAN_BYTES);
  let events: unknown;
  try {
    events = JSON.parse(text);
  } catch {
    return { text: "", loadedBytes: 0, hasMore: false };
  }
  if (!Array.isArray(events)) return { text: "", loadedBytes: 0, hasMore: false };
  const normalized = Buffer.from(`${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
  const length = Math.min(normalized.byteLength, maxBytes);
  const start = normalized.byteLength - length;
  let window = normalized.subarray(start);
  if (start > 0) {
    const newline = window.indexOf(0x0a);
    window = newline < 0 ? window.subarray(window.length) : window.subarray(newline + 1);
  }
  return { text: window.toString("utf8"), loadedBytes: length, hasMore: start > 0 };
}

/**
 * Convert a TodoWrite tool_use's `args.todos` into the TaskInfo[] the renderer's
 * task_update reducer expects, or null when the args carry no valid todo array.
 * Mirrors core's task.ts (parseTodos → toTaskInfos + the "all items completed ⇒
 * clear the panel" rule) so a disk-rebuilt session restores the SAME panel the
 * live tool would have shown. Kept as a local copy — main can't import core
 * runtime values, only types.
 */
function todosToTasks(args: Record<string, unknown>): TaskInfoLike[] | null {
  const raw = args.todos;
  if (!Array.isArray(raw)) return null;
  const parsed: { content: string; status: TodoStatus; activeForm: string }[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    if (typeof o.content !== "string") continue;
    const status = o.status;
    if (status !== "pending" && status !== "in_progress" && status !== "completed") continue;
    const activeForm = typeof o.activeForm === "string" ? o.activeForm : o.content;
    parsed.push({ content: o.content, status, activeForm });
  }
  const allDone = parsed.length > 0 && parsed.every((t) => t.status === "completed");
  if (allDone) return [];
  return parsed.map((t, i) => ({
    id: String(i + 1),
    subject: t.content,
    activeForm: t.activeForm,
    status: t.status,
  }));
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return (content as ContentBlockLike[])
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("");
  }
  return "";
}

function imageBlockCount(content: unknown): number {
  return Array.isArray(content)
    ? (content as ContentBlockLike[]).filter((b) => b && b.type === "image").length
    : 0;
}

/** Compactions whose checkpoint core records with a note (engine/compaction-checkpoint.ts). */
const AUTO_COMPACTIONS = ["summary", "snip", "window", "emergency"] as const;
type AutoCompaction = (typeof AUTO_COMPACTIONS)[number];

type Terminal = Extract<StreamEvent, { type: "turn_complete" }>;

export function transcriptToFoldItems(
  jsonl: string,
  options: {
    persistedIncompleteRunId?: string;
    journalRun?: (turnId: string) => { terminal?: Terminal } | undefined;
    journalIdentityLost?: () => boolean;
  } = {},
): FoldItem[] {
  const items: FoldItem[] = [];
  let externalTurnId: string | undefined;
  let lastExternalTerminal: string | undefined;
  let turnId: string | undefined;
  let clientMessageId: string | undefined;
  let nativeRequest = false;
  let nativeTerminal = false;
  let fallbackBoundary: number | undefined;
  const appendBoundary = (timestamp?: number) => {
    fallbackBoundary = items.length;
    items.push({
      kind: "stream",
      event: {
        type: "turn_complete",
        reason:
          !nativeRequest && options.journalIdentityLost?.() ? "replay_incomplete" : "completed",
      },
      timestamp,
    });
  };
  const finishExternal = (timestamp?: number) => {
    if (!externalTurnId) return;
    if (fallbackBoundary !== undefined) items.splice(fallbackBoundary, 1);
    items.push({
      kind: "stream",
      event: options.journalRun?.(externalTurnId)?.terminal ?? {
        type: "turn_complete",
        reason: "replay_incomplete",
      },
      timestamp,
    });
    lastExternalTerminal = externalTurnId;
    externalTurnId = undefined;
    fallbackBoundary = undefined;
  };
  // Current turn boundaries follow the model response. Older transcripts could
  // write a boundary before that response, so close any trailing content once
  // more at EOF to keep its completion/footer at the real end.
  let lastTs: number | undefined;
  let sawBoundary = false;
  let pendingContentAfterBoundary = false;
  // Notes written by automatic compaction, by id → the compaction that ran.
  const compactionNotes = new Map<string, AutoCompaction>();
  for (const raw of jsonl.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let ev: TranscriptEvent;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const rawEvent = parsed as Record<string, unknown>;
      if (
        typeof rawEvent.type !== "string" ||
        rawEvent.type.length > 256 ||
        (rawEvent.data !== undefined &&
          (!rawEvent.data || typeof rawEvent.data !== "object" || Array.isArray(rawEvent.data)))
      ) {
        continue;
      }
      ev = {
        id:
          typeof rawEvent.id === "string" &&
          rawEvent.id.length <= 512 &&
          !rawEvent.id.includes("\0")
            ? rawEvent.id
            : "",
        type: rawEvent.type,
        timestamp:
          typeof rawEvent.timestamp === "number" &&
          Number.isFinite(rawEvent.timestamp) &&
          rawEvent.timestamp >= 0
            ? rawEvent.timestamp
            : undefined,
        turnNumber:
          typeof rawEvent.turnNumber === "number" && Number.isSafeInteger(rawEvent.turnNumber)
            ? rawEvent.turnNumber
            : 0,
        data: (rawEvent.data ?? {}) as Record<string, unknown>,
      };
    } catch {
      continue; // skip malformed lines, mirroring core Transcript.loadFromFile
    }
    const d = ev.data ?? {};
    // Real wall-clock the event was persisted at — carried onto each FoldItem so
    // replay can stamp the original createdAt/doneAt (proper "asked at / answered
    // at / elapsed") instead of leaving them blank (which read as 0s elapsed).
    const ts = typeof ev.timestamp === "number" ? ev.timestamp : undefined;
    const previousTs = lastTs;
    if (ts !== undefined) lastTs = ts;
    if (ev.type === "turn_boundary") {
      sawBoundary = true;
      pendingContentAfterBoundary = false;
    } else if (ev.type === "message") {
      if (d.role === "assistant") pendingContentAfterBoundary = true;
      else if (
        d.role === "user" &&
        d.source !== "goal-control" &&
        (d.externalRuntimeSubmission ||
          (!d.steerId && d.injected !== true) ||
          (d.injected === true &&
            typeof d.clientMessageId === "string" &&
            d.clientMessageId.trim()))
      ) {
        // A new unanswered submission is not evidence of an assistant reply.
        // In particular, a crash after input persistence must not manufacture
        // an instantaneous successful completion at that user's timestamp.
        pendingContentAfterBoundary = false;
        finishExternal(previousTs);
        turnId = ev.id || undefined;
        clientMessageId = typeof d.clientMessageId === "string" ? d.clientMessageId : undefined;
        nativeRequest = false;
        nativeTerminal = false;
        fallbackBoundary = undefined;
        const journal = ev.id ? options.journalRun?.(ev.id) : undefined;
        if (
          ev.id &&
          (d.externalRuntimeSubmission ||
            journal?.terminal ||
            (!d.pendingRunInput && (journal || ev.id === options.persistedIncompleteRunId)))
        ) {
          externalTurnId = ev.id;
        }
      }
    } else if (ev.type === "tool_use" || ev.type === "tool_result") {
      pendingContentAfterBoundary = true;
    } else if (ev.type === "turn_stopped" || ev.type === "error") {
      pendingContentAfterBoundary = false;
    }
    switch (ev.type) {
      case "session_meta":
        items.push({
          kind: "stream",
          event: { type: "session_started", sessionId: String(d.sessionId ?? ""), promptTokens: 0 },
          timestamp: ts,
        });
        break;
      case "message": {
        if (isContextEvent(ev)) break;
        const role = String(d.role ?? "");
        if (role === "user") {
          // Synthetic system-reminder turns (background-job completion
          // notifications) are persisted as `role:user` so the model sees them
          // as a user message, but they are NOT the user's own input. Live they
          // never render as a user bubble — only the assistant's reply shows —
          // so a disk rebuild must hide their text too, or the feed sprouts a
          // phantom bubble like "10分钟到了，打开小红书". The engine marks them
          // `injected:true` (steering messages are real user input and are NOT
          // marked, so they correctly survive as bubbles). See engine.ts run().
          if (d.injected === true) {
            // A separately submitted internal run still owns its replies. Keep
            // its identity without exposing the machine prompt. In-run hook /
            // goal reminders have no submit id and must not open a new turn.
            if (typeof d.clientMessageId === "string" && d.clientMessageId.trim()) {
              items.push({
                kind: "user",
                text: "",
                injected: true,
                clientMessageId: d.clientMessageId,
                ...(ev.id ? { sourceEventId: ev.id } : {}),
                timestamp: ts,
              });
            }
            break;
          }
          const hasDisplayText = typeof d.displayText === "string" && d.displayText.trim();
          const images = hasDisplayText ? 0 : imageBlockCount(d.content);
          // External runtimes persist the path block their CLI reads.
          const referenced = hasDisplayText
            ? undefined
            : splitAttachmentReferences(textOf(d.content));
          const attachments = referenced?.references.map((reference) => ({
            kind: reference.kind,
            path: reference.path,
            absPath: reference.path,
            sessionId: "",
            originalName: reference.path.split(/[\\/]/).filter(Boolean).pop() ?? reference.path,
          }));
          items.push({
            kind: "user",
            text: hasDisplayText
              ? (d.displayText as string)
              : referenced
                ? referenced.text
                : textOf(d.content),
            ...(images > 0 ? { images } : {}),
            ...(attachments?.length ? { attachments } : {}),
            ...(d.steerId ? { steerId: String(d.steerId) } : {}),
            ...(typeof d.clientMessageId === "string" && d.clientMessageId
              ? { clientMessageId: d.clientMessageId }
              : {}),
            ...(ev.id ? { sourceEventId: ev.id } : {}),
            timestamp: ts,
          });
        } else if (role === "assistant") {
          const assistantText = textOf(d.content);
          items.push({
            kind: "stream",
            event: { type: "stream_request_start", turnNumber: ev.turnNumber },
            timestamp: ts,
          });
          items.push({
            kind: "stream",
            event: {
              type: "text_delta",
              text: assistantText,
            },
            timestamp: ts,
          });
          items.push({
            kind: "stream",
            event: {
              type: "assistant_message",
              message: {
                role: "assistant",
                content: d.content as string | ContentBlock[],
              },
            },
            timestamp: ts,
          });
        }
        break;
      }
      case "tool_use": {
        items.push({
          kind: "stream",
          event: {
            type: "tool_use_start",
            toolCall: {
              id: String(d.toolCallId ?? ""),
              toolName: String(d.toolName ?? ""),
              args: (d.args ?? {}) as Record<string, unknown>,
            },
          },
          timestamp: ts,
        });
        // A TodoWrite call carries the canonical todo snapshot in its args. The
        // engine only re-emits it as a task_update inside run() (i.e. on the
        // NEXT send), so a plain session reopen / disk rebuild would otherwise
        // show an empty task panel even though the todos are right here. Mirror
        // the live tool: also emit a synthetic task_update so the pinned panel
        // re-hydrates from disk. (Same conversion as core's task.ts —
        // parse → position-based ids → "all done ⇒ clear".)
        if (String(d.toolName ?? "") === "TodoWrite") {
          const tasks = todosToTasks((d.args ?? {}) as Record<string, unknown>);
          if (tasks) {
            items.push({ kind: "stream", event: { type: "task_update", tasks }, timestamp: ts });
          }
        }
        break;
      }
      case "tool_result": {
        const question = readBlockingQuestion(d);
        items.push({
          kind: "stream",
          event: {
            type: "tool_result",
            result: {
              id: String(d.toolCallId ?? ""),
              toolName: String(d.toolName ?? ""),
              result: d.result as string | undefined,
              error: d.error as string | undefined,
              isError: d.isError as boolean | undefined,
              ...(question ? { question } : {}),
              ...(Array.isArray(d.contentBlocks)
                ? {
                    contentBlocks: d.contentBlocks.filter(
                      (block): block is ContentBlock =>
                        !!block && typeof block === "object" && typeof block.type === "string",
                    ),
                  }
                : {}),
            },
          },
          timestamp: ts,
        });
        break;
      }
      case "subagent": {
        // Sub-agent spawn anchor → rebuild its card. We emit agent_start here
        // (sync, from the anchor); the async getSessionTranscript post-pass
        // reads sessions/<agentId>/ for status + result and appends the
        // matching agent_end / agent_backgrounded. agentId === childSid.
        const agentId = String(d.agentId ?? "");
        if (agentId) {
          items.push({
            kind: "stream",
            event: {
              type: "agent_start",
              agentId,
              ...(typeof d.name === "string" ? { name: d.name } : {}),
              description: String(d.description ?? ""),
            },
            timestamp: ts,
          });
        }
        break;
      }
      case "turn_diff": {
        const snapshot = turnDiffFromData(d);
        if (!snapshot) break;
        items.push({
          kind: "stream",
          event: {
            type: "turn_diff",
            ...snapshot,
            ...(typeof d.runId === "string" ? { runId: d.runId } : {}),
            ...(typeof d.agentId === "string" ? { agentId: d.agentId } : {}),
          },
          timestamp: ts,
        });
        break;
      }
      case "external_file_changes": {
        const changedFiles = Array.isArray(d.changedFiles)
          ? d.changedFiles.filter(
              (file): file is string => typeof file === "string" && file.length > 0,
            )
          : [];
        const cwd = typeof d.cwd === "string" ? d.cwd : "";
        if (changedFiles.length === 0 || !cwd) break;
        const provenance = sanitizeExternalChangedFilesProvenance(d.provenance, changedFiles);
        const status = d.status === "failed" ? "failed" : "completed";
        items.push({
          kind: "stream",
          event: {
            type: "background_agent_completed",
            agentId: String(d.jobId ?? "external-file-changes"),
            description: String(d.description ?? "DriveAgent file changes"),
            status,
            workKind: "cc",
            changedFiles,
            ...(provenance ? { changedFilesProvenance: provenance } : {}),
            cwd,
            ...(typeof d.originClientMessageId === "string"
              ? { originClientMessageId: d.originClientMessageId }
              : {}),
            enqueuedAt: ts ?? 0,
          },
          timestamp: ts,
        });
        break;
      }
      case "turn_boundary":
        if (!externalTurnId && !nativeTerminal) appendBoundary(ts);
        break;
      case "model_request_boundary":
        if (turnId && d.version === 1 && typeof d.logicalCallId === "string") nativeRequest = true;
        break;
      case "run_result": {
        // An exported native run may have a receipt even when it never wrote a boundary.
        if (
          nativeTerminal ||
          !turnId ||
          externalTurnId ||
          lastExternalTerminal === turnId ||
          !clientMessageId ||
          d.clientMessageId !== clientMessageId ||
          !options.journalIdentityLost?.()
        )
          break;
        const result = d.result as Record<string, unknown> | undefined;
        if (
          !result ||
          (result.runId !== turnId &&
            (result.runId !== undefined || fallbackBoundary === undefined))
        )
          break;
        const terminal = externalRunTerminal(result);
        if (!terminal) break;
        const item: FoldItem = { kind: "stream", event: terminal, timestamp: ts };
        if (fallbackBoundary === undefined) items.push(item);
        else items[fallbackBoundary] = item;
        fallbackBoundary = undefined;
        nativeTerminal = true;
        pendingContentAfterBoundary = false;
        break;
      }
      case "external_run_result": {
        const terminal = d.version === 1 && externalRunTerminal(d);
        if (
          terminal &&
          typeof d.turnId === "string" &&
          d.turnId !== lastExternalTerminal &&
          (!turnId || (externalTurnId ?? turnId) === d.turnId)
        ) {
          const item: FoldItem = { kind: "stream", event: terminal, timestamp: ts };
          if (!externalTurnId && fallbackBoundary !== undefined) items[fallbackBoundary] = item;
          else items.push(item);
          lastExternalTerminal = d.turnId;
          externalTurnId = undefined;
          fallbackBoundary = undefined;
          pendingContentAfterBoundary = false;
        }
        break;
      }
      case "context_checkpoint":
        // Checkpoints carry model replay snapshots, never user-facing chat.
        // Restore only the boundary marker when hydrating desktop/mobile.
        if (
          d.version !== 1 ||
          typeof d.noteId !== "string" ||
          typeof d.coveredThroughEventId !== "string" ||
          typeof d.checksum !== "string" ||
          !Array.isArray(d.messages) ||
          !Array.isArray(d.clientMessageIds)
        ) {
          break;
        }
        items.push({
          kind: "stream",
          event: {
            type: "context_compact",
            strategy: compactionNotes.get(d.noteId) ?? "notes",
            before: 0,
            after: 0,
          },
          timestamp: ts,
        });
        break;
      case "context_note": {
        const compaction = AUTO_COMPACTIONS.find((strategy) => strategy === d.compaction);
        if (compaction) compactionNotes.set(ev.id, compaction);
        break;
      }
      case "summary":
        items.push({
          kind: "stream",
          event: {
            type: "context_compact",
            strategy: "summary",
            before: 0,
            after: 0,
            ...(d.trigger === "context_transfer" &&
            d.sourceRange &&
            typeof d.sourceRange === "object"
              ? {
                  contextTransfer: {
                    summary: String(d.summary ?? ""),
                    sourceSessionId: String(
                      (d.sourceRange as Record<string, unknown>).sessionId ?? "",
                    ),
                    fromEventId: String(
                      (d.sourceRange as Record<string, unknown>).fromEventId ?? "",
                    ),
                    toEventId: String((d.sourceRange as Record<string, unknown>).toEventId ?? ""),
                    sourceEventCount: Number(d.sourceEventCount ?? 0),
                    estimatedTokens: Number(d.estimatedTokens ?? 0),
                  },
                }
              : {}),
          } as never,
          timestamp: ts,
        });
        break;
      case "context_transfer": {
        const sourceRange =
          d.sourceRange && typeof d.sourceRange === "object"
            ? (d.sourceRange as Record<string, unknown>)
            : {};
        items.push({
          kind: "stream",
          event: {
            type: "context_transfer",
            summary: String(d.summary ?? ""),
            sourceSessionId: String(sourceRange.sessionId ?? ""),
            fromEventId: String(sourceRange.fromEventId ?? ""),
            toEventId: String(sourceRange.toEventId ?? ""),
            sourceEventCount: Number(d.sourceEventCount ?? 0),
            estimatedTokens: Number(d.estimatedTokens ?? 0),
          },
          timestamp: ts,
        });
        break;
      }
      case "error":
        // Older recorders tagged external errors even before per-run receipts.
        // The error proves attribution. A later verified terminal owns the reason.
        if (d.source === "external-runtime" && turnId && turnId !== lastExternalTerminal)
          externalTurnId ??= turnId;
        items.push({
          kind: "stream",
          event: { type: "error", error: String(d.error ?? "error") },
          timestamp: ts,
        });
        break;
      case "turn_stopped":
        // User interrupted this turn — rebuild the renderer's stop marker so
        // the interrupted turn renders flat (not folded). No elapsed on replay
        // (the in-memory live one had it; the marker alone keeps it unfolded).
        items.push({ kind: "turn_stopped", timestamp: ts });
        break;
      case "goal_progress":
        items.push({
          kind: "stream",
          event: {
            type: "goal_progress",
            ...(typeof d.goalId === "string" ? { goalId: d.goalId } : {}),
            status: (d.status as "not_met" | "met" | "exhausted") ?? "not_met",
            // A corrupt/hand-edited transcript may carry a non-numeric `round`;
            // Number("abc") === NaN would propagate invalid state. Fall back to 0.
            round: Number.isFinite(Number(d.round)) ? Number(d.round) : 0,
            ...(typeof d.gaps === "string" ? { gaps: d.gaps } : {}),
            ...(typeof d.waitingForUser === "string" ? { waitingForUser: d.waitingForUser } : {}),
            ...goalProgressReplayFields(d),
          },
          timestamp: ts,
        });
        break;
      // session lifecycle events with no renderer representation are ignored.
    }
    if (items.length > MAX_FOLD_ITEMS * 2) {
      const discarded = items.length - MAX_FOLD_ITEMS;
      items.splice(0, discarded);
      fallbackBoundary =
        fallbackBoundary !== undefined && fallbackBoundary >= discarded
          ? fallbackBoundary - discarded
          : undefined;
    }
  }
  // Close the final turn if its content (the trailing summary message and any
  // late tools) arrived after the last turn_boundary. Without this the last
  // turn never gets a turn_complete, so its files_changed card stays pinned
  // before the closing summary text instead of at the turn's end.
  if (externalTurnId) finishExternal(lastTs);
  else if (!nativeTerminal && sawBoundary && pendingContentAfterBoundary) appendBoundary(lastTs);
  return items.slice(-MAX_FOLD_ITEMS);
}

function transcriptJournalRuns(baseDir: string, sessionId: string) {
  const runs = new Map<string, { terminal?: Terminal }>();
  let after: string | undefined;
  let through: string | undefined;
  let identityLost = false;
  for (let page = 0; page < 8; page++) {
    const result = readOutputJournal(baseDir, sessionId, { after, through });
    if (result.status !== "ok") {
      identityLost = result.status === "cursor_invalid";
      if (identityLost) runs.clear();
      break;
    }
    for (const { runId, event } of result.frames) {
      if (!runId) continue;
      const run = runs.get(runId) ?? {};
      runs.set(runId, run);
      if (event?.type === "turn_complete" && !event.agentId) {
        const terminal = externalRunTerminal(event);
        if (terminal && !run.terminal) run.terminal = terminal;
      }
    }
    if (result.complete || !result.next || result.next === after) break;
    after = result.next;
    through = result.through;
  }
  return { runs, identityLost };
}

/**
 * Read + convert the transcript for `sessionId`. `baseDir` overridable for
 * tests; defaults to core's CODE_SHELL_HOME-aware sessions root. Returns []
 * when absent/empty.
 */
export async function getSessionTranscript(
  sessionId: string,
  baseDir: string = sessionsRoot(),
): Promise<FoldItem[]> {
  const page = await getSessionTranscriptPage(
    sessionId,
    { maxBytes: MAX_FOLDED_TRANSCRIPT_SCAN_BYTES },
    baseDir,
  );
  return page.items;
}

export interface SessionTranscriptPage {
  items: FoldItem[];
  /** Number of bytes covered from the current end of transcript.jsonl. */
  loadedBytes: number;
  /** True when older bytes remain before this cumulative tail window. */
  hasMore: boolean;
}

/**
 * Read a cumulative tail window for paged chat hydration. Callers increase
 * `maxBytes` when the user asks for older history, then replace their folded
 * snapshot with the returned one. Re-folding one contiguous suffix avoids
 * splitting a tool/turn state machine across independently folded pages.
 */
export async function getSessionTranscriptPage(
  sessionId: string,
  options: { maxBytes?: number } = {},
  baseDir: string = sessionsRoot(),
): Promise<SessionTranscriptPage> {
  if (!isSafeSessionId(sessionId)) return { items: [], loadedBytes: 0, hasMore: false };
  const requested = options.maxBytes;
  const maxBytes =
    typeof requested === "number" && Number.isSafeInteger(requested) && requested > 0
      ? Math.min(requested, MAX_TRANSCRIPT_PAGE_BYTES)
      : DEFAULT_TRANSCRIPT_PAGE_BYTES;
  try {
    const source = await resolveTranscriptSource(sessionId, baseDir);
    if (!source) return { items: [], loadedBytes: 0, hasMore: false };
    const page = await readTranscriptWindow(source, maxBytes);
    const state = SessionManager.readSessionState(sessionId, baseDir);
    // Starting or selecting a provider can update state.provider before it owns any input.
    const persistedIncompleteRunId =
      state?.status === "replay_incomplete" ? state.runId : undefined;
    let runs: ReturnType<typeof transcriptJournalRuns> | undefined;
    const journal = () => (runs ??= transcriptJournalRuns(baseDir, sessionId));
    const items = await enrichSubagentCards(
      transcriptToFoldItems(page.text, {
        persistedIncompleteRunId,
        journalRun: (id) => journal().runs.get(id),
        journalIdentityLost: () => journal().identityLost,
      }),
      baseDir,
    );
    return { items, loadedBytes: page.loadedBytes, hasMore: page.hasMore };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { items: [], loadedBytes: 0, hasMore: false };
    }
    throw error;
  }
}

/** Statuses that mean the sub-agent finished/ended (terminal). Anything else
 *  (stuck "active") means it never wrapped up → render as interrupted. */
const SUBAGENT_DONE_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "model_error",
  "aborted_streaming",
]);

/**
 * Expand each replayed sub-agent `agent_start` (from a "subagent" anchor) into a
 * full card by reading the sub-agent's own session (sessions/<agentId>/):
 *   - assistant messages + tool calls/results → agent-scoped detail events
 *   - terminal status   → agent_end (done) — completed shows ✓, others ✗
 *   - stuck "active"     → agent_end{error:"中断"} so the card reads interrupted,
 *                          not a forever-spinning "running"
 * agentId === the sub-agent's session id (agent_id===childSid). Best-effort: a
 * missing/unreadable sub-agent session just leaves the bare agent_start (card
 * shows running) rather than failing the whole transcript.
 */
async function enrichSubagentCards(items: FoldItem[], baseDir: string): Promise<FoldItem[]> {
  const out: FoldItem[] = [];
  let enriched = 0;
  let remainingBytes = MAX_SUBAGENT_ENRICHMENT_BYTES;
  let remainingDetails = MAX_SUBAGENT_DETAIL_ITEMS;
  for (const item of items) {
    out.push(item);
    if (item.kind !== "stream" || item.event.type !== "agent_start") continue;
    const agentId = item.event.agentId;
    if (!isSafeSessionId(agentId) || enriched >= MAX_ENRICHED_SUBAGENTS) continue;
    enriched += 1;

    let status: string;
    let resultText = "";
    let resultError: string | undefined;
    let endedAt = item.timestamp;
    try {
      const agentDir = path.join(baseDir, agentId);
      const agentDirInfo = await fs.lstat(agentDir);
      if (agentDirInfo.isSymbolicLink() || !agentDirInfo.isDirectory()) continue;
      const stateFile = path.join(agentDir, "state.json");
      const stateInfo = await fs.lstat(stateFile);
      if (stateInfo.isSymbolicLink() || !stateInfo.isFile()) continue;
      const state = JSON.parse(await readBoundedFile(stateFile, MAX_SUBAGENT_STATE_BYTES)) as {
        status?: string;
      };
      status = typeof state.status === "string" ? state.status : "active";
    } catch {
      continue; // no sub-agent session on disk → leave bare agent_start
    }
    try {
      const transcriptFile = path.join(baseDir, agentId, "transcript.jsonl");
      const transcriptInfo = await fs.lstat(transcriptFile);
      if (transcriptInfo.isSymbolicLink() || !transcriptInfo.isFile()) throw new Error("invalid");
      if (remainingBytes > 0 && remainingDetails > 0) {
        const page = await readTailWindow(
          transcriptFile,
          Math.min(MAX_SUBAGENT_TRANSCRIPT_SCAN_BYTES, remainingBytes),
        );
        remainingBytes -= page.loadedBytes;
        // Reuse the normal transcript parser for validation and tool-result
        // fidelity. Only detail events belong to the child card: replaying its
        // users, session_started, turn_complete or errors directly would mutate
        // the parent's conversation, run state or task list.
        for (const detail of transcriptToFoldItems(page.text)) {
          if (detail.timestamp && detail.timestamp > (endedAt ?? 0)) {
            endedAt = detail.timestamp;
          }
          if (detail.kind !== "stream") continue;
          const event = detail.event;
          if (event.type === "error") {
            resultError = event.error;
            continue;
          }
          if (event.type === "text_delta" && event.text.trim()) {
            const text = (resultText ? "\n\n" : "") + event.text;
            resultText = (resultText + text).slice(-MAX_SUBAGENT_RESULT_CHARS);
            if (remainingDetails > 0) {
              out.push({ ...detail, event: { ...event, text, agentId } });
              remainingDetails -= 1;
            }
          } else if (
            remainingDetails > 0 &&
            (event.type === "tool_use_start" || event.type === "tool_result")
          ) {
            out.push({ ...detail, event: { ...event, agentId } });
            remainingDetails -= 1;
          }
        }
      }
    } catch {
      /* no transcript → empty result, still mark terminal/interrupted below */
    }

    if (SUBAGENT_DONE_STATUSES.has(status)) {
      out.push({
        kind: "stream",
        event: {
          type: "agent_end",
          agentId,
          description: item.event.description,
          text: resultText || undefined,
          ...(status !== "completed"
            ? { error: resultError || (status === "cancelled" ? "子代理已取消" : "子代理未完成") }
            : {}),
        },
        timestamp: endedAt,
      });
    } else {
      // Stuck "active" — never wrapped up → interrupted. agent_end{error} so the
      // card resolves to a failed/interrupted state, not an eternal spinner.
      out.push({
        kind: "stream",
        event: {
          type: "agent_end",
          agentId,
          description: item.event.description,
          error: "上次会话中断,未完成",
        },
        timestamp: endedAt,
      });
    }
  }
  return out;
}
