/**
 * The local log of approval decisions that people made: approvals and model
 * questions answered in the desktop window, on a paired phone or through
 * Mimi in IM, including prompts from external Claude Code / Codex sessions.
 * Decisions nobody made by hand (full access answering for the user, rules,
 * timeouts, cancellations) are never recorded. The Host's storage thread owns
 * the file; Main and the Host reach it through private business calls.
 */

export type ApprovalLogResult = "approved" | "denied" | "answered";

/** Where the person decided. A phone or IM channel is named when known. */
export type ApprovalLogVia =
  | { kind: "desktop" }
  | { kind: "phone"; device?: string }
  | { kind: "im"; channel?: string };

/** Set only for an external session. */
export type ApprovalLogRuntime = "claude" | "codex";

/** One decision, as a recording surface submits it. */
export interface ApprovalLogEntry {
  /** When the kernel or the external runtime accepted the decision (epoch ms). */
  at: number;
  result: ApprovalLogResult;
  via: ApprovalLogVia;
  runtime?: ApprovalLogRuntime;
  /** The session's title and project are looked up by id when the log is shown. */
  sessionId?: string;
  cwd?: string;
  /** Empty when the recording surface never saw the request's details. */
  toolName: string;
  summary: string;
  /** Why it was denied, as the person wrote it. */
  reason?: string;
  /** The answer to a model question. */
  answer?: string;
  /** A remembered range; a one-off decision carries none. */
  scope?: "session" | "project";
  pathScope?: "file" | "dir" | "tool";
}

export interface ApprovalLogRecord extends ApprovalLogEntry {
  id: string;
  /** Imported from the window's former local history. */
  legacy?: true;
}

export interface ApprovalLogCursor {
  at: number;
  id: string;
}

export interface ApprovalLogQuery {
  /** Defaults to 100, at most 500. */
  limit?: number;
  /** Continue after this record (records are newest first). */
  before?: ApprovalLogCursor;
  via?: ApprovalLogVia["kind"];
  result?: ApprovalLogResult;
}

export interface ApprovalLogPage {
  records: ApprovalLogRecord[];
  /** Pass as `before` for the next page; absent on the last page. */
  next?: ApprovalLogCursor;
  /** Stored entries this version cannot read. They stay in the file untouched. */
  unreadable: number;
}

/** The window's former localStorage history entries, imported once as is. */
export interface LegacyApprovalImport {
  entries: unknown[];
}

export interface LegacyApprovalImportResult {
  imported: number;
  /** Already in the log under the same stable key. */
  duplicates: number;
  /** Outside what the log keeps (older than 90 days, or beyond the newest 5,000). */
  expired: number;
  invalid: number;
}

export interface ApprovalLogOperations {
  "approvalLog/append": { input: { records: ApprovalLogEntry[] }; result: { ids: string[] } };
  "approvalLog/list": { input: ApprovalLogQuery; result: ApprovalLogPage };
  "approvalLog/importLegacy": {
    input: LegacyApprovalImport;
    result: LegacyApprovalImportResult;
  };
}

export const APPROVAL_LOG_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const APPROVAL_LOG_MAX_RECORDS = 5_000;
/** Longest accepted value per field, in UTF-16 code units. */
export const APPROVAL_LOG_LIMITS = {
  id: 600,
  sessionId: 256,
  cwd: 1024,
  toolName: 200,
  summary: 500,
  reason: 500,
  answer: 500,
  device: 100,
  channel: 64,
} as const;

/** Shorten to at most `max` code units, ending with "…", without splitting a surrogate pair. */
export function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end) + "…";
}

const SUMMARY_ARGS = ["command", "file_path", "path", "url", "pattern", "query"] as const;

/** The tool and a one-line summary, chosen as the approvals page summarises a request. */
export function approvalLogSubject(
  request: { toolName?: unknown; args?: unknown; description?: unknown } | undefined,
): { toolName: string; summary: string } {
  const toolName = typeof request?.toolName === "string" ? request.toolName : "";
  const args =
    request?.args && typeof request.args === "object" && !Array.isArray(request.args)
      ? (request.args as Record<string, unknown>)
      : {};
  let summary = "";
  for (const key of SUMMARY_ARGS) {
    const value = args[key];
    if (typeof value === "string" && value) {
      summary = value;
      break;
    }
  }
  if (!summary)
    summary =
      typeof request?.description === "string" && request.description
        ? request.description
        : toolName;
  return {
    toolName: clipText(toolName, APPROVAL_LOG_LIMITS.toolName),
    summary: clipText(summary, APPROVAL_LOG_LIMITS.summary),
  };
}
