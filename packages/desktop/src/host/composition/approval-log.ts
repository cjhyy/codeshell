import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { mutateJsonFile } from "@cjhyy/code-shell-core/internal";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import {
  APPROVAL_LOG_LIMITS,
  APPROVAL_LOG_MAX_RECORDS,
  APPROVAL_LOG_RETENTION_MS,
  approvalLogSubject,
  maskedText,
  recordQuietly,
  type ApprovalLogCursor,
  type ApprovalLogDecision,
  type ApprovalLogEntry,
  type ApprovalLogOperations,
  type ApprovalLogPage,
  type ApprovalLogQuery,
  type ApprovalLogRecord,
  type ApprovalLogVia,
  type LegacyApprovalImport,
  type LegacyApprovalImportResult,
} from "../../shared/approval-log.js";
import { claimBusinessCommit, type BusinessGrant, type BusinessMethods } from "./business-calls.js";

/**
 * The log lives beside the sessions root, never in it: everything in the root
 * is taken for a session. It goes where core keeps a root's own state
 * (packages/core/src/storage/database.ts, openWriter):
 * `<parent>/.codeshell-state/<sha256 of the root's name>/`, which sibling
 * roots sharing a parent never share. A write locks the file's directory, and
 * core locks the container when it opens its database, so the log has a
 * directory of its own in there, and its lock is `approval-log.lock` beside it.
 */
const STATE_DIRECTORY = ".codeshell-state";
const APPROVAL_LOG_DIRECTORY = "approval-log";
const APPROVAL_LOG_FILE = "approvals-v1.json";
/** Where a root's log is; the root must exist. */
export function approvalLogFile(sessionsRoot: string): string {
  const root = realpathSync(sessionsRoot);
  const key = createHash("sha256").update(basename(root)).digest("hex");
  return join(dirname(root), STATE_DIRECTORY, key, APPROVAL_LOG_DIRECTORY, APPROVAL_LOG_FILE);
}
/** A larger file is refused rather than replaced. */
const MAX_FILE_BYTES = 16 * 1024 * 1024;
/** A write keeps the newest records that fit; the count and age limits normally bind first. */
const WRITE_BUDGET_BYTES = 8 * 1024 * 1024;
const MAX_APPEND = 100;
const MAX_IMPORT = 1_000;
const DEFAULT_PAGE = 100;
const MAX_PAGE = 500;
const RESULTS = new Set(["approved", "denied", "answered", "skipped"]);
const ENTRY_FIELDS = new Set([
  "at",
  "result",
  "via",
  "runtime",
  "sessionId",
  "requestId",
  "cwd",
  "toolName",
  "summary",
  "reason",
  "answer",
  "scope",
  "pathScope",
]);
const RECORD_FIELDS = new Set([...ENTRY_FIELDS, "id", "legacy"]);
const PHONE_FIELDS = new Set(["kind", "device"]);
const IM_FIELDS = new Set(["kind", "channel"]);

type Fields = Record<string, unknown>;
function isFields(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function onlyFields(value: Fields, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}
const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const fits = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max;
/** Absent, or a non-empty string within the limit. */
const optionalText = (value: unknown, max: number) =>
  value === undefined || (fits(value, max) && value.length > 0);

function readVia(value: unknown): ApprovalLogVia | undefined {
  if (!isFields(value)) return;
  if (value.kind === "desktop")
    return Object.keys(value).length === 1 ? { kind: "desktop" } : undefined;
  if (value.kind === "phone") {
    if (!onlyFields(value, PHONE_FIELDS)) return;
    if (!optionalText(value.device, APPROVAL_LOG_LIMITS.device)) return;
    return value.device === undefined
      ? { kind: "phone" }
      : { kind: "phone", device: value.device as string };
  }
  if (value.kind === "im") {
    if (!onlyFields(value, IM_FIELDS)) return;
    if (!optionalText(value.channel, APPROVAL_LOG_LIMITS.channel)) return;
    return value.channel === undefined
      ? { kind: "im" }
      : { kind: "im", channel: value.channel as string };
  }
}

/** A complete, known-field decision, or undefined. Never repairs or guesses a value. */
function readEntry(value: Fields): ApprovalLogEntry | undefined {
  const via = readVia(value.via);
  if (
    !via ||
    !isTime(value.at) ||
    !RESULTS.has(value.result as string) ||
    (value.runtime !== undefined && value.runtime !== "claude" && value.runtime !== "codex") ||
    !optionalText(value.sessionId, APPROVAL_LOG_LIMITS.sessionId) ||
    !optionalText(value.requestId, APPROVAL_LOG_LIMITS.requestId) ||
    !optionalText(value.cwd, APPROVAL_LOG_LIMITS.cwd) ||
    !fits(value.toolName, APPROVAL_LOG_LIMITS.toolName) ||
    !fits(value.summary, APPROVAL_LOG_LIMITS.summary) ||
    !optionalText(value.reason, APPROVAL_LOG_LIMITS.reason) ||
    !optionalText(value.answer, APPROVAL_LOG_LIMITS.answer) ||
    (value.scope !== undefined && value.scope !== "session" && value.scope !== "project") ||
    (value.pathScope !== undefined &&
      value.pathScope !== "file" &&
      value.pathScope !== "dir" &&
      value.pathScope !== "tool")
  )
    return;
  const optional = [
    "runtime",
    "sessionId",
    "requestId",
    "cwd",
    "reason",
    "answer",
    "scope",
    "pathScope",
  ] as const;
  return {
    at: value.at,
    result: value.result as ApprovalLogEntry["result"],
    via,
    toolName: value.toolName,
    summary: value.summary,
    ...Object.fromEntries(
      optional.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]),
    ),
  };
}

function readRecord(value: unknown): ApprovalLogRecord | undefined {
  if (!isFields(value) || !onlyFields(value, RECORD_FIELDS)) return;
  if (!fits(value.id, APPROVAL_LOG_LIMITS.id) || !value.id) return;
  if (value.legacy !== undefined && value.legacy !== true) return;
  const entry = readEntry(value);
  if (!entry) return;
  return { id: value.id, ...(value.legacy ? { legacy: true as const } : {}), ...entry };
}

function appendInput(input: unknown): ApprovalLogEntry[] {
  if (!isFields(input) || !onlyFields(input, new Set(["records"])) || !Array.isArray(input.records))
    throw Error("Invalid approval log append");
  const { records } = input;
  if (!records.length || records.length > MAX_APPEND) throw Error("Invalid approval log append");
  return records.map((value) => {
    const entry = isFields(value) && onlyFields(value, ENTRY_FIELDS) ? readEntry(value) : undefined;
    if (!entry) throw Error("Invalid approval log entry");
    return entry;
  });
}

/** The one check of a page query, wherever it arrives: the storage thread or the workbench port. */
export function approvalLogQuery(input: unknown): ApprovalLogQuery {
  if (!isFields(input) || !onlyFields(input, new Set(["limit", "before", "via", "result"])))
    throw Error("Invalid approval log query");
  const { limit, before, via, result } = input;
  if (
    (limit !== undefined &&
      (typeof limit !== "number" ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > MAX_PAGE)) ||
    (before !== undefined &&
      (!isFields(before) ||
        !onlyFields(before, new Set(["at", "id"])) ||
        !isTime(before.at) ||
        !fits(before.id, APPROVAL_LOG_LIMITS.id))) ||
    (via !== undefined && via !== "desktop" && via !== "phone" && via !== "im") ||
    (result !== undefined && !RESULTS.has(result as string))
  )
    throw Error("Invalid approval log query");
  return input as ApprovalLogQuery;
}

const datedAt = (row: unknown) => (isFields(row) && isTime(row.at) ? row.at : undefined);
const rowId = (row: unknown) => (isFields(row) && typeof row.id === "string" ? row.id : "");

/** Newest first, then by id in code-unit order; entries without a time sort last. */
function newestFirst(a: unknown, b: unknown): number {
  const x = datedAt(a);
  const y = datedAt(b);
  if (x !== y) {
    if (x === undefined) return 1;
    if (y === undefined) return -1;
    return y - x;
  }
  const i = rowId(a);
  const j = rowId(b);
  return i === j ? 0 : i < j ? 1 : -1;
}

/** The retention every write applies. Unreadable entries are kept as they are while they fit. */
function retain(rows: unknown[], now: number): unknown[] {
  const cutoff = now - APPROVAL_LOG_RETENTION_MS;
  const kept = rows
    .filter((row) => {
      const at = datedAt(row);
      return at === undefined || at >= cutoff;
    })
    .sort(newestFirst)
    .slice(0, APPROVAL_LOG_MAX_RECORDS);
  let bytes = 64;
  let count = 0;
  for (const row of kept) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > WRITE_BUDGET_BYTES) break;
    count++;
  }
  return kept.slice(0, count);
}

/** Reads (and replaces) the log inside the cross-process lock on its own directory. */
function change<R>(
  sessionsRoot: string,
  mutation: (rows: unknown[]) => { value?: unknown[]; result: R },
) {
  // As core does: the root and every directory of the log are real directories,
  // so the lock and the file never follow a link, and only this user enters them.
  mkdirSync(sessionsRoot, { recursive: true, mode: 0o700 });
  if (!lstatSync(sessionsRoot).isDirectory()) throw Error("The sessions root is unusable");
  const file = approvalLogFile(sessionsRoot);
  const directory = dirname(file);
  for (const path of [dirname(dirname(directory)), dirname(directory), directory]) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (!lstatSync(path).isDirectory()) throw Error("The approval log directory is unusable");
  }
  return mutateJsonFile<unknown[], R>(file, {
    maxBytes: MAX_FILE_BYTES,
    mode: 0o600,
    parse(raw) {
      if (raw === undefined) return [];
      const data: unknown = JSON.parse(raw);
      // A file this version does not understand is left exactly as it is.
      if (!isFields(data) || data.version !== 1 || !Array.isArray(data.records))
        throw Error("The approval log is unreadable and was left unchanged");
      return data.records;
    },
    serialize: (records) => JSON.stringify({ version: 1, records }),
    mutation,
  }) as R;
}

/** Runs on the Host storage thread: the lock's retry waits synchronously. */
export function appendApprovalLog(
  sessionsRoot: string,
  input: unknown,
  permit?: Int32Array,
  now = Date.now(),
): { ids: string[] } {
  const entries = appendInput(input);
  return change(sessionsRoot, (rows) => {
    // A time later than now would top every page and never age out.
    const added = entries.map((entry) => ({
      id: randomUUID(),
      ...entry,
      at: Math.min(entry.at, now),
    }));
    if (permit) claimBusinessCommit(permit);
    return { value: retain([...added, ...rows], now), result: { ids: added.map((row) => row.id) } };
  });
}

const before = (record: ApprovalLogRecord, cursor: ApprovalLogCursor) =>
  record.at < cursor.at || (record.at === cursor.at && record.id < cursor.id);

export function listApprovalLog(
  sessionsRoot: string,
  input: unknown,
  now = Date.now(),
): ApprovalLogPage {
  const query = approvalLogQuery(input);
  const cutoff = now - APPROVAL_LOG_RETENTION_MS;
  return change(sessionsRoot, (rows) => {
    let unreadable = 0;
    const matches: ApprovalLogRecord[] = [];
    for (const row of rows) {
      const record = readRecord(row);
      if (!record) unreadable++;
      else if (
        record.at >= cutoff &&
        (!query.via || record.via.kind === query.via) &&
        (!query.result || record.result === query.result) &&
        (!query.before || before(record, query.before))
      )
        matches.push(record);
    }
    matches.sort(newestFirst);
    const records = matches.slice(0, query.limit ?? DEFAULT_PAGE);
    const last = records.at(-1);
    return {
      result: {
        records,
        ...(last && matches.length > records.length ? { next: { at: last.at, id: last.id } } : {}),
        unreadable,
      },
    };
  });
}

/** The one check of an import request: an object holding at most 1,000 raw entries. */
export function legacyApprovalImport(input: unknown): LegacyApprovalImport {
  if (
    !isFields(input) ||
    !onlyFields(input, new Set(["entries"])) ||
    !Array.isArray(input.entries) ||
    input.entries.length > MAX_IMPORT
  )
    throw Error("Invalid legacy approval import");
  return { entries: input.entries };
}

/** One entry of the window's former localStorage history, or undefined. */
function legacyRecord(value: unknown): ApprovalLogRecord | undefined {
  if (!isFields(value) || (value.decision !== "approve" && value.decision !== "deny")) return;
  const { envelope, at, reason } = value;
  if (!isTime(at) || (reason !== undefined && typeof reason !== "string") || !isFields(envelope))
    return;
  const { requestId, sessionId, request } = envelope;
  if (
    // A session id and a request id together stay within a record id.
    !fits(requestId, APPROVAL_LOG_LIMITS.requestId) ||
    !requestId ||
    (sessionId !== undefined && !fits(sessionId, APPROVAL_LOG_LIMITS.sessionId)) ||
    !isFields(request) ||
    typeof request.toolName !== "string" ||
    !request.toolName
  )
    return;
  const denied = value.decision === "deny";
  const question = request.toolName === "__ask_user__";
  return {
    id: `legacy:${sessionId ?? ""}:${requestId}:${at}`,
    legacy: true,
    at,
    result: denied ? (question ? "skipped" : "denied") : question ? "answered" : "approved",
    via: { kind: "desktop" },
    ...(sessionId ? { sessionId: sessionId as string } : {}),
    requestId,
    ...approvalLogSubject(request),
    ...(denied && reason ? { reason: maskedText(reason, APPROVAL_LOG_LIMITS.reason) } : {}),
  };
}

/** A request in its session names one decision; an entry without a request id names none. */
function decisionKey(entry: ApprovalLogEntry): string | undefined {
  return entry.requestId === undefined
    ? undefined
    : JSON.stringify([entry.sessionId ?? "", entry.requestId]);
}

/**
 * Imports the window's former history; a stable key per entry makes repeats
 * no-ops, and a decision the log already holds (the Host logged it, or the
 * history kept it twice) is not imported again.
 */
export function importLegacyApprovals(
  sessionsRoot: string,
  input: unknown,
  permit?: Int32Array,
  now = Date.now(),
): LegacyApprovalImportResult {
  const { entries } = legacyApprovalImport(input);
  const cutoff = now - APPROVAL_LOG_RETENTION_MS;
  return change(sessionsRoot, (rows) => {
    const known = new Set(rows.map(rowId));
    const decided = new Set<string>();
    for (const row of rows) {
      const record = readRecord(row);
      const key = record && decisionKey(record);
      if (key) decided.add(key);
    }
    const added: ApprovalLogRecord[] = [];
    let duplicates = 0;
    let expired = 0;
    let invalid = 0;
    for (const entry of entries) {
      const record = legacyRecord(entry);
      const key = record && decisionKey(record);
      if (!record) invalid++;
      else if (known.has(record.id) || (key && decided.has(key))) duplicates++;
      else if (record.at < cutoff) expired++;
      else {
        known.add(record.id);
        if (key) decided.add(key);
        // Its key keeps the time the window gave; the record is never dated after now.
        added.push({ ...record, at: Math.min(record.at, now) });
      }
    }
    if (!added.length) return { result: { imported: 0, duplicates, expired, invalid } };
    const value = retain([...added, ...rows], now);
    const kept = new Set(value.map(rowId));
    const imported = added.filter((record) => kept.has(record.id)).length;
    if (permit) claimBusinessCommit(permit);
    return {
      value,
      result: { imported, duplicates, expired: expired + added.length - imported, invalid },
    };
  });
}

/** The commands the storage thread serves; recordDecision is answered by the Host first. */
type ApprovalLogCommand = Exclude<keyof ApprovalLogOperations, "approvalLog/recordDecision">;
export function isApprovalLogCommand(command: string): command is ApprovalLogCommand {
  return (
    command === "approvalLog/append" ||
    command === "approvalLog/list" ||
    command === "approvalLog/importLegacy"
  );
}

/** The storage thread's entry point for every approval log command. */
export function runApprovalLog(
  sessionsRoot: string,
  command: ApprovalLogCommand,
  payload: unknown,
) {
  const { input, permit } = (payload ?? {}) as { input?: unknown; permit?: Int32Array };
  if (command === "approvalLog/append") return appendApprovalLog(sessionsRoot, input, permit);
  if (command === "approvalLog/list") return listApprovalLog(sessionsRoot, input);
  if (command === "approvalLog/importLegacy")
    return importLegacyApprovals(sessionsRoot, input, permit);
  throw Error("Unknown approval log command");
}

/** Main-private business calls, served by the Host storage thread. */
export function approvalLogOperations(storage: Promise<Pick<StateStorage, "request">>) {
  function forward<K extends ApprovalLogCommand>(method: K) {
    return async (input: ApprovalLogOperations[K]["input"], grant: BusinessGrant) => {
      const owner = await storage;
      grant.assertCurrent();
      const result = await owner.request<ApprovalLogOperations[K]["result"]>(method, {
        input,
        permit: grant.permit,
      });
      if (result === null) throw Error("Approval log storage unavailable");
      return result;
    };
  }
  return {
    "approvalLog/append": forward("approvalLog/append"),
    "approvalLog/list": forward("approvalLog/list"),
    "approvalLog/importLegacy": forward("approvalLog/importLegacy"),
  } satisfies Pick<BusinessMethods, ApprovalLogCommand>;
}

const DECISION_FIELDS = new Set(["sessionId", "requestId", "decision", "via", "at"]);
/** Main's (or a window's) account of a decision Core accepted. */
function readApprovalLogDecision(input: unknown): ApprovalLogDecision {
  const via = isFields(input) ? readVia(input.via) : undefined;
  if (
    !isFields(input) ||
    !onlyFields(input, DECISION_FIELDS) ||
    !via ||
    !fits(input.sessionId, APPROVAL_LOG_LIMITS.sessionId) ||
    !input.sessionId ||
    !fits(input.requestId, APPROVAL_LOG_LIMITS.requestId) ||
    !input.requestId ||
    !isTime(input.at) ||
    !(typeof input.decision === "string" || isFields(input.decision))
  )
    throw Error("Invalid approval decision");
  const { sessionId, requestId, decision, at } = input;
  return { sessionId, requestId, decision, via, at };
}

/**
 * Logs decisions Core accepted, with what the Host saw of each request
 * (`entryFor`; undefined when the request was nobody's decision).
 */
export function kernelDecisionLog(
  storage: Promise<Pick<StateStorage, "request">>,
  entryFor: (decision: ApprovalLogDecision) => ApprovalLogEntry | undefined,
) {
  async function append(decision: ApprovalLogDecision, grant?: BusinessGrant) {
    const entry = entryFor(decision);
    if (!entry) return false;
    const owner = await storage;
    grant?.assertCurrent();
    const result = await owner.request<{ ids: string[] }>("approvalLog/append", {
      input: { records: [entry] },
      ...(grant ? { permit: grant.permit } : {}),
    });
    if (result === null) throw Error("Approval log storage unavailable");
    return true;
  }
  return {
    /** A phone's decision: Main names the request; only the Host saw what it asked. */
    "approvalLog/recordDecision": async (input: unknown, grant: BusinessGrant) => ({
      recorded: await append(readApprovalLogDecision(input), grant),
    }),
    /** A window's decision that Core accepted through this Host. Never throws or waits. */
    recordWindowDecision(params: Record<string, unknown>, failed: (error: unknown) => void) {
      recordQuietly(
        (decision: ApprovalLogDecision) => append(decision),
        () =>
          readApprovalLogDecision({
            sessionId: params.sessionId,
            requestId: params.requestId,
            decision: params.decision,
            via: { kind: "desktop" },
            at: Date.now(),
          }),
        failed,
      );
    },
  };
}
