import { createHash } from "node:crypto";
import type { SessionState, TerminalReason, TranscriptEvent } from "@cjhyy/code-shell-core";
import {
  outputUserMessage,
  parseHistoryAttachmentInput,
  type OutputJournalFrame,
  type OutputJournalPage,
} from "@cjhyy/code-shell-core/internal";
import type { SessionOutputPage } from "@cjhyy/code-shell-core/session-v2";

const terminalReasons: ReadonlySet<string> = new Set<TerminalReason>([
  "completed",
  "stop_hook_prevented",
  "hook_stopped",
  "prompt_too_long",
  "model_error",
  "replay_incomplete",
  "unverified_write",
  "batch_incomplete",
  "aborted_streaming",
  "aborted_tools",
  "max_turns",
  "goal_budget_exhausted",
  "image_error",
]);
const completionKinds = new Set(["background_wait", "goal_control_stop", "limit_stop"]);

function terminal(reason: unknown, completionKind: unknown): SessionOutputPage["state"]["status"] {
  if (typeof reason !== "string" || !terminalReasons.has(reason)) {
    return {
      kind: "unknown",
      ...(typeof reason === "string" && { reported: reason.slice(0, 128) }),
    };
  }
  if (completionKind === undefined) return { kind: "terminal", reason };
  if (typeof completionKind === "string" && completionKinds.has(completionKind))
    return { kind: "terminal", reason, completionKind };
  return {
    kind: "unknown",
    ...(typeof completionKind === "string" && { reported: completionKind.slice(0, 128) }),
  };
}

export function sessionState(state: SessionState): SessionOutputPage["state"] {
  const status = state.status;
  return {
    stateVersion: state.stateRevision ?? 0,
    status:
      status === "active" || status === "paused"
        ? { kind: status }
        : terminal(status, state.lastCompletionKind),
  };
}

export function journalFailure(page: OutputJournalPage) {
  if (page.reason === "retention_expired") return "expired";
  if (page.status === "cursor_invalid") return "invalid_cursor";
  return page.status === "unavailable" ? "unavailable" : "gap";
}

type InputReceiptRow = {
  inputId: string;
  token: string;
  turnId: string | null;
  rejection: string | null;
};

export const workbenchTranscriptBytes = 16 * 1024 * 1024;
export const workbenchInputLimit = 64;

const omittedHistory = new Set([
  "tool_use", "tool_result", "subagent", "external_file_changes", "turn_diff",
  "goal_progress", "turn_stopped", "error",
]);

function* completeTranscript(transcript: string) {
  let start = 0;
  for (let end = transcript.indexOf("\n"); end >= 0; end = transcript.indexOf("\n", start)) {
    if (end > start) yield JSON.parse(transcript.slice(start, end)) as TranscriptEvent;
    start = end + 1;
  }
}

/** Rebuild only receipt-backed user display from the transcript. These rows do
 * not establish journal coverage, even when all the receipts have a match. */
export function recoverWorkbenchInputs(
  transcript: string,
  receipts: readonly InputReceiptRow[],
  sessionId: string,
  cwd: string,
) {
  const { items, hasHistory, complete } =
    projectWorkbenchInputs(completeTranscript(transcript), receipts, sessionId, cwd);
  const partial = !complete || (transcript.length > 0 && !transcript.endsWith("\n")) ||
    receipts.filter((row) => row.turnId && !row.rejection).length > items.length;
  if (items.length) return { kind: "inputs" as const, items, ...(partial && { partial: true as const }) };
  if (hasHistory || partial) return { kind: "unavailable" as const };
  if (receipts.some((row) => !row.rejection)) return { kind: "pending" as const };
  return { kind: receipts.length ? "rejected" as const : "empty" as const };
}

export function projectWorkbenchInputs(
  records: Iterable<TranscriptEvent>,
  receipts: readonly InputReceiptRow[],
  sessionId: string,
  cwd: string,
) {
  const accepted = new Map(receipts.filter((row) => row.turnId && !row.rejection)
    .map((row) => [row.inputId, row]));
  const matches = new Map<string, { row: InputReceiptRow; data: TranscriptEvent["data"] }>();
  const ambiguous = new Set<string>();
  let hasHistory = false;
  let complete = true;
  for (const record of records) {
    if (record?.type === "session_meta") continue;
    hasHistory = true;
    if (record?.type !== "message") {
      if (!record || omittedHistory.has(record.type)) complete = false;
      continue;
    }
    const data = record.data;
    if (data?.injected || data?.authority === "system" ||
        data?.authority === "agent" || data?.authority === "policy") continue;
    const row = typeof data?.clientMessageId === "string" ? accepted.get(data.clientMessageId) : undefined;
    if (!row || data?.role !== "user" || data.sessionInputToken !== row.token) {
      complete = false;
      continue;
    }
    if (record.id !== row.turnId || matches.has(row.inputId) ||
        (typeof data.content !== "string" && !Array.isArray(data.content))) {
      ambiguous.add(row.inputId);
      complete = false;
      continue;
    }
    matches.set(row.inputId, { row, data });
  }
  let bytes = 0;
  const items = [];
  for (const [inputId, { row, data }] of matches) {
    if (ambiguous.has(inputId)) continue;
    try {
      const item = projectWorkbenchInput(row, data, sessionId, cwd);
      bytes += Buffer.byteLength(JSON.stringify(item));
      if (bytes > 2 * 1024 * 1024) {
        complete = false;
        break;
      }
      items.push(item);
    } catch {
      complete = false;
    }
  }
  return { items, hasHistory, complete };
}

function projectWorkbenchInput(
  row: InputReceiptRow,
  data: Parameters<typeof outputUserMessage>[0],
  sessionId: string,
  cwd: string,
) {
  const { text, transcriptMessage, historyAttachments } = outputUserMessage(data, sessionId, cwd);
  return {
    inputId: row.inputId,
    turnId: row.turnId!,
    text,
    ...(transcriptMessage && {
      display: { content: transcriptMessage.content, displayText: transcriptMessage.displayText },
    }),
    attachments: historyAttachments?.files.map(({ name, mime, size, leaf }) => ({
      name, mime, size, path: `.code-shell/attachments/${sessionId}/${leaf}`,
    })) ?? [],
  };
}

export function itemId(frame: OutputJournalFrame) {
  return createHash("sha256").update(frame.cursor).digest("hex");
}

/** Project public text without exposing model-facing attachment paths. */
export function itemText(frame: OutputJournalFrame): string | undefined {
  const e = frame.event;
  switch (e?.type) {
    case "session_user_message":
      return (
        parseHistoryAttachmentInput(e.historyAttachments)?.text ??
        (typeof e.text === "string" ? e.text : undefined)
      );
    case "steer_injected":
    case "text_delta":
    case "turn_complete":
      return typeof e.text === "string" ? e.text : undefined;
    case "assistant_message":
      return Array.isArray(e.message?.content)
        ? e.message.content
            .flatMap((block) =>
              block?.type === "text" && typeof block.text === "string" ? [block.text] : [],
            )
            .join("")
        : typeof e.message?.content === "string"
          ? e.message.content
          : undefined;
    case "tool_use_start":
      return typeof e.toolCall?.toolName === "string" ? e.toolCall.toolName : undefined;
    default:
      return undefined;
  }
}

export function projectJournal(
  scope: Pick<SessionOutputPage, "hostId" | "projectId" | "sessionId">,
  page: OutputJournalPage,
): Pick<SessionOutputPage, "journal" | "items" | "turns"> {
  if (page.status !== "ok" || !page.from || !page.through || !page.next)
    return { journal: { status: journalFailure(page) }, items: [], turns: [] };
  const turns: SessionOutputPage["turns"] = [];
  const items: SessionOutputPage["items"] = [];
  let after = page.from;
  for (const frame of page.frames) {
    const preceding = after;
    after = frame.cursor;
    if (frame.fragment && frame.fragment.index !== 0) continue;
    const event = frame.event;
    const rawAgent = (event as { agentId?: unknown } | undefined)?.agentId;
    const agentId = typeof rawAgent === "string" ? rawAgent.slice(0, 256) : undefined;
    const source: SessionOutputPage["items"][number]["source"] = {
      runtime: "native",
      producer: frame.producer?.kind ?? (frame.runId ? "protocol" : "unknown"),
      ...(frame.producer?.id && { producerId: frame.producer.id.slice(0, 256) }),
      ...(agentId && { agentId }),
    };
    const turnId = frame.runId && frame.runId.length <= 256 ? frame.runId : undefined;
    if (
      turnId &&
      rawAgent === undefined &&
      (event?.type === "session_started" || event?.type === "turn_complete")
    )
      turns.push({
        turnId,
        sequence: frame.sequence,
        source,
        status:
          event.type === "session_started"
            ? { kind: "active" }
            : terminal(event.reason, event.completionKind),
      });
    const key = itemId(frame);
    const text = itemText(frame);
    const history = event?.type === "session_user_message" && !event.injected ? event : undefined;
    const attachmentInput = parseHistoryAttachmentInput(history?.historyAttachments);
    const files = attachmentInput?.files;
    const content = history?.transcriptMessage?.content;
    const hasLegacyAttachments = Array.isArray(content)
      ? content.some(
          (block) =>
            block.type === "image" || /<attached-(?:file|directory|image-paths)\b/.test(block.text),
        )
      : typeof content === "string" && /<attached-(?:file|directory|image-paths)\b/.test(content);
    items.push({
      itemId: key,
      ...(turnId && { turnId }),
      sequence: frame.sequence,
      source,
      kind: frame.fragment
        ? "large_output"
        : typeof event?.type === "string"
          ? event.type.slice(0, 128)
          : "unknown",
      ...(text !== undefined && { preview: text.slice(0, 2048) }),
      detail: { ...scope, after: preceding, itemId: key },
      ...(files?.length && {
        attachments: files.map(({ attachmentId, name, mime, size }) => ({
          attachmentId,
          name,
          mime,
          size,
        })),
      }),
      ...((attachmentInput?.unavailable ||
        (!attachmentInput && (hasLegacyAttachments || history?.attachments?.length))) && {
        attachmentsUnavailable: true,
      }),
    });
  }
  return {
    journal: {
      status: "ok",
      from: page.from,
      through: page.through,
      next: page.next,
      complete: page.complete,
      historicalGap: page.historicalGap === true,
      ...(page.earlier !== undefined && { earlier: page.earlier }),
    },
    items,
    turns,
  };
}
