/**
 * The local log of approval decisions that people made: approvals and model
 * questions answered in the desktop window, on a paired phone or through
 * Mimi in IM, including prompts from external Claude Code / Codex sessions.
 * Only a decision its surface names as a person's is recorded (the window's
 * `manual` marker, a phone, an IM conversation): full access answering for the
 * user, rules, timeouts and cancellations name nobody and are never recorded.
 * The Host's storage thread owns the file; Main and the Host reach it through
 * private business calls. Credentials in a summary, reason or answer are
 * masked before the text is clipped, so no part of one is kept.
 */
import { redactText } from "./redact-secrets.js";

/** `skipped`: a model question the person declined to answer. */
export type ApprovalLogResult = "approved" | "denied" | "answered" | "skipped";

/** Where the person decided. A phone or IM channel is named when known. */
export type ApprovalLogVia =
  | { kind: "desktop" }
  | { kind: "phone"; device?: string }
  | { kind: "im"; channel?: string };

/** Where the person decided, or how to find out once the decision was delivered. */
export type ApprovalLogViaSource = ApprovalLogVia | (() => ApprovalLogVia);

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
  /** The request decided; with the session it names one decision. */
  requestId?: string;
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
  /** Already in the log: the same entry, or a decision on the same request in the same session. */
  duplicates: number;
  /** Outside what the log keeps (older than 90 days, or beyond the newest 5,000). */
  expired: number;
  invalid: number;
}

/** A kernel `agent/approve` decision that was accepted, named by its request. */
export interface ApprovalLogDecision {
  sessionId: string;
  requestId: string;
  /** Exactly as the kernel accepted it. */
  decision: unknown;
  via: ApprovalLogVia;
  at: number;
}

/**
 * One of the Host's private approval log calls, as a surface in Main makes it.
 * It returns the call's own result, so a stand-in that returns nothing is refused.
 */
export type ApprovalLogCall<K extends keyof ApprovalLogOperations> = (
  method: K,
  input: ApprovalLogOperations[K]["input"],
) => Promise<ApprovalLogOperations[K]["result"]>;

/** Where a surface in Main sends what it records; a record that fails is only reported. */
export interface ApprovalLogSink {
  append(entry: ApprovalLogEntry): unknown;
  failed(error: unknown): void;
}

export interface ApprovalLogOperations {
  "approvalLog/append": { input: { records: ApprovalLogEntry[] }; result: { ids: string[] } };
  /** A decision whose request only the Host saw; it adds the request's details. */
  "approvalLog/recordDecision": { input: ApprovalLogDecision; result: { recorded: boolean } };
  "approvalLog/list": { input: ApprovalLogQuery; result: ApprovalLogPage };
  "approvalLog/importLegacy": {
    input: LegacyApprovalImport;
    result: LegacyApprovalImportResult;
  };
}

/** The approvals page reads the log over the workbench port; the Host checks the query as `approvalLog/list` does. */
export interface ApprovalLogReads {
  // Picked: a port parameter is a plain record, which an interface is not.
  "approvals/log": {
    params: Pick<ApprovalLogQuery, keyof ApprovalLogQuery>;
    result: ApprovalLogPage;
  };
}

/** The window hands its former localStorage history to the log once, as a document-bound write. */
export interface ApprovalLogEdits {
  "approvals/importLegacy": { input: LegacyApprovalImport; result: LegacyApprovalImportResult };
}

export const APPROVAL_LOG_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const APPROVAL_LOG_MAX_RECORDS = 5_000;
/** Longest accepted value per field, in UTF-16 code units. */
export const APPROVAL_LOG_LIMITS = {
  id: 600,
  sessionId: 256,
  requestId: 256,
  cwd: 1024,
  toolName: 200,
  summary: 500,
  reason: 500,
  answer: 500,
  device: 100,
  channel: 64,
} as const;

/** Of a longer text only this much is masked and shown: the Host masks every request it logs. */
const MASKED_PREFIX = 16 * 1024;
/** How much of the masked prefix's end is never shown. */
const CUT_MARGIN = 2 * 1024;
const TOKEN_CHARACTER = /[\w%+/=.~-]/;

/**
 * Masks the credentials in a text, then clips it: clipping first can keep a
 * token's start. Of a longer text only the first 16 KiB is masked, and a
 * secret the cut splits may no longer match its rule, so the last 2 KiB of
 * the masked text are dropped, with any run of token characters reaching into
 * them: it could be the start of a longer secret.
 */
export function maskedText(text: string, max: number): string {
  if (text.length <= MASKED_PREFIX) return clipText(redactText(text), max);
  const masked = redactText(text.slice(0, MASKED_PREFIX));
  let end = Math.max(0, masked.length - CUT_MARGIN);
  while (
    end > 0 &&
    TOKEN_CHARACTER.test(masked.charAt(end - 1)) &&
    TOKEN_CHARACTER.test(masked.charAt(end))
  )
    end -= 1;
  return clipText(`${masked.slice(0, end).trimEnd()}…`, max);
}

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
    summary: maskedText(summary, APPROVAL_LOG_LIMITS.summary),
  };
}

/** Set by hosts and deadlines, never by a person (`ApprovalResult.failure`). */
const AUTOMATIC_FAILURES = new Set([
  "cancelled",
  "session_closed",
  "owner_lost",
  "timed_out",
  "unavailable",
  "policy_denied",
]);

function boundedVia(via: ApprovalLogVia): ApprovalLogVia {
  if (via.kind === "phone")
    return via.device
      ? { kind: "phone", device: clipText(via.device, APPROVAL_LOG_LIMITS.device) }
      : { kind: "phone" };
  if (via.kind === "im")
    // A channel is an identifier: a shortened one would name another channel.
    return via.channel && via.channel.length <= APPROVAL_LOG_LIMITS.channel
      ? { kind: "im", channel: via.channel }
      : { kind: "im" };
  return { kind: "desktop" };
}

/**
 * The entry for a decision the kernel or an external runtime accepted.
 * `subject` is what the recording surface saw of the request; nothing is
 * filled in from anywhere else. Undefined: a host or deadline decided it.
 */
export function approvalLogEntry(input: {
  at: number;
  via: ApprovalLogVia;
  decision: unknown;
  subject?: { toolName: string; summary: string };
  sessionId?: string;
  requestId?: string;
  cwd?: string;
  runtime?: ApprovalLogRuntime;
}): ApprovalLogEntry | undefined {
  const { decision, subject } = input;
  const fields =
    decision && typeof decision === "object" && !Array.isArray(decision)
      ? (decision as Record<string, unknown>)
      : {};
  if (AUTOMATIC_FAILURES.has(fields.failure as string)) return;
  const text = (value: unknown, max: number) =>
    typeof value === "string" && value ? maskedText(value, max) : undefined;
  let detail: Pick<ApprovalLogEntry, "result" | "reason" | "answer" | "scope" | "pathScope">;
  const question = subject?.toolName === "__ask_user__";
  if (typeof decision === "string") {
    // Core takes a bare string as the answer to an asynchronous question.
    detail = { result: "answered", answer: text(decision, APPROVAL_LOG_LIMITS.answer) };
  } else if (fields.approved !== true) {
    // Only the person's own words are a reason; a host's `explanation` is not kept.
    detail = {
      result: question ? "skipped" : "denied",
      reason: text(fields.reason, APPROVAL_LOG_LIMITS.reason),
    };
  } else if (question || typeof fields.answer === "string") {
    detail = { result: "answered", answer: text(fields.answer, APPROVAL_LOG_LIMITS.answer) };
  } else {
    // Core remembers a grant only with `always` and a session or project range.
    const remembered =
      fields.always === true && (fields.scope === "session" || fields.scope === "project");
    detail = { result: "approved" };
    if (remembered) {
      detail.scope = fields.scope as "session" | "project";
      if (fields.pathScope === "file" || fields.pathScope === "dir" || fields.pathScope === "tool")
        detail.pathScope = fields.pathScope;
    }
  }
  const { sessionId, requestId, cwd, runtime } = input;
  return {
    at: input.at,
    via: boundedVia(input.via),
    ...(runtime ? { runtime } : {}),
    // Identifiers and paths are kept whole or not at all.
    ...(sessionId && sessionId.length <= APPROVAL_LOG_LIMITS.sessionId ? { sessionId } : {}),
    ...(requestId && requestId.length <= APPROVAL_LOG_LIMITS.requestId ? { requestId } : {}),
    ...(cwd && cwd.length <= APPROVAL_LOG_LIMITS.cwd ? { cwd } : {}),
    toolName: subject?.toolName ?? "",
    summary: subject?.summary ?? "",
    ...Object.fromEntries(Object.entries(detail).filter(([, value]) => value !== undefined)),
  } as ApprovalLogEntry;
}

/**
 * A decision as Core or an external runtime receives it. `explanation` is the
 * host's own wording for the model when the person gave no reason (an IM
 * refusal); it travels as the reason and is never logged as theirs.
 */
export function deliveredDecision<T extends { reason?: string; explanation?: string }>(
  decision: T,
): Omit<T, "explanation"> {
  const { explanation, ...delivered } = decision;
  return explanation !== undefined && delivered.reason === undefined
    ? { ...delivered, reason: explanation }
    : delivered;
}

/** Main's surfaces log through the Host: one private business call per record. */
export function approvalLogSink(
  callBusiness: ApprovalLogCall<"approvalLog/append">,
  failed: (error: unknown) => void,
): ApprovalLogSink {
  return { append: (entry) => callBusiness("approvalLog/append", { records: [entry] }), failed };
}

/** Hands one record to `record` without letting it throw into, block or fail its caller. */
export function recordQuietly<T>(
  record: ((value: T) => unknown) | undefined,
  build: () => T | undefined,
  failed: (error: unknown) => void,
): void {
  if (!record) return;
  const report = (error: unknown) => {
    try {
      failed(error);
    } catch {
      // A broken logger cannot change a decision that was already accepted.
    }
  };
  try {
    const value = build();
    if (value !== undefined) void Promise.resolve(record(value)).catch(report);
  } catch (error) {
    report(error);
  }
}

/**
 * As {@link recordQuietly}, once the current task is done: the decision's own
 * delivery goes first, and anything `build` reads (a phone's pairing record)
 * is read after it.
 */
export function recordAfterDelivery<T>(
  record: ((value: T) => unknown) | undefined,
  build: () => T | undefined,
  failed: (error: unknown) => void,
): void {
  setTimeout(() => recordQuietly(record, build, failed), 0);
}
