import { turnFileSummary } from "./session-history-turn-files.js";
import { createHash } from "node:crypto";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  sessionItemLimits as limits,
  type SessionV3Params,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { publishedHead, type directoryActivitySink } from "./session-directory-activity.js";
import type { ChangeCursors, Recovery } from "./session-history-change-cursor.js";
import type { HistoryCursorScope } from "./session-history-cursor.js";
import type { SessionHistoryIndex, SessionHistoryProjection } from "./session-history-index.js";
import { fitHistoryItem, historyJsonBytes } from "./session-history-item-size.js";
import type { HistoryRead, HistoryReadContext } from "./session-history-pages.js";
import { readItem, scanChanges } from "./session-history-queries.js";
import { historyTurnOf, TURN_COLUMNS } from "./session-history-store.js";
import { withChildLink, type ChildLinks } from "./session-child-links.js";

type Method = "session-v2/sessions/changes";
type Params = SessionV3Params<Method>;
type Changes = SessionV3Result<Method>;
type Projection = Extract<SessionHistoryProjection, { status: "ok" }>;
const expired = { status: "expired", code: -32021 } as const;
const invalid = { status: "invalid", reason: "params" } as const;
const tooLarge = { status: "tooLarge" } as const;
const empty = (next: number): Exclude<Changes, { reset: true }> => ({
  reset: false,
  turns: [],
  items: [],
  removed: [],
  more: false,
  next,
});
const continuing = historyJsonBytes({ ...empty(0), more: true, next: "x".repeat(128) });

export type HistoryRegistration = ReturnType<typeof directoryActivitySink>["registration"];

/** Use exactly the same public identity as open, including the project and
 * creation time. The caller independently authorizes the registered address. */
export function unpublishedIncarnation(
  {
    hostId,
    sessionId,
    projectId,
    createdAt,
  }: { hostId: string; sessionId: string; projectId: string; createdAt: number },
  coverage: string,
) {
  return (
    "unpublished:" +
    createHash("sha256")
      .update(JSON.stringify([hostId, projectId, sessionId, createdAt, coverage]))
      .digest("hex")
  );
}

function measured(result: Changes, room: number): HistoryRead<Changes> {
  const bytes = historyJsonBytes(result);
  return bytes <= room ? { status: "ok", result, bytes } : tooLarge;
}

function page(
  db: StorageDatabase,
  projection: Projection,
  scope: HistoryCursorScope,
  cursors: ChangeCursors,
  start: number | Recovery,
  limit: number,
  room: number,
  links?: ChildLinks,
): HistoryRead<Changes> {
  const { watermark, incarnation, sessionId } = projection;
  const prior = typeof start === "number" ? undefined : start;
  if (typeof start === "number" && start > watermark) return invalid;
  if (prior && prior.checked > watermark) return expired;
  const reset = () => measured({ reset: true, watermark }, room);
  const result = empty(watermark);
  const terminal = historyJsonBytes(result);
  let pageBytes = 0;
  let count = 0;
  let bytes = 0;
  let saved: Recovery | undefined;
  let more = false;
  const keys = scanChanges(db, sessionId, typeof start === "number" ? start : start.after);
  let current = keys.next();
  // Charge complete public JSON rows, once per delivery including a later
  // revision of an already sent row. Page framing and commas are counted
  // separately against the single-response cap. Preflight the remaining
  // suffix even with limit=1, but only once for an unchanged projection.
  while (!current.done) {
    if (more && prior?.checked === watermark) break;
    const { key, rowid } = current.value;
    if (key.ordinal > watermark) throw Error("Change beyond projected head");
    if (++count + (prior?.entries ?? 0) > limits.changesBudgetEntries) return reset();
    const { kind, turnId, itemId, ordinal } = key;
    const turn =
      kind === "turns"
        ? historyTurnOf(db.get(`SELECT ${TURN_COLUMNS} FROM turns WHERE rowid = ?`, [rowid])!)
        : undefined;
    const removed = kind === "removed" ? { turnId, itemId, removedOrdinal: ordinal } : undefined;
    // HistoryBatch stores JSON.stringify(publicItem) verbatim. Measure the
    // blob in SQLite before fetching any potentially oversized body.
    const stored =
      kind === "items"
        ? db.get<{ bytes: number; type: string }>(
            "SELECT type,length(CAST(json AS BLOB)) AS bytes FROM items WHERE rowid = ?",
            [rowid],
          )!
        : undefined;
    // Count the public capture window rather than charging private indexed
    // detail against recovery or delivering it in a push.
    // A goal can contain three independently escaped 64 KiB previews.
    // Fit the whole row before charging the same JSON to recovery and push.
    // A sub-agent carries a child Session id only from a verified link, never
    // the copy Core folded into the stored row.
    const preview =
      stored?.type === "fileChange"
        ? turnFileSummary(readItem(db, rowid))
        : stored?.type === "subAgent"
          ? withChildLink(readItem(db, rowid), links)
          : stored?.type === "goal" && stored.bytes + continuing > room
            ? fitHistoryItem(readItem(db, rowid), room - continuing)?.item
            : undefined;
    const size = preview
      ? historyJsonBytes(preview)
      : (stored?.bytes ?? historyJsonBytes(turn ?? removed));
    bytes += size;
    if (bytes + (prior?.bytes ?? 0) > limits.changesBudgetBytes) return reset();
    current = keys.next();
    if (more) continue;
    const addition = size + (result[kind].length ? 1 : 0);
    const header = current.done ? terminal : continuing;
    if (count > limit || pageBytes + addition + header > room) {
      more = true;
      continue;
    }
    if (turn) result.turns.push(turn);
    else if (removed) result.removed.push(removed);
    else {
      const item = preview ?? readItem(db, rowid);
      if (
        historyJsonBytes(item) !== size ||
        item.updatedOrdinal !== ordinal ||
        item.itemId !== itemId ||
        item.turnId !== turnId
      )
        throw Error("Invalid change body");
      result.items.push(item);
    }
    pageBytes += addition;
    saved = {
      after: key,
      entries: (prior?.entries ?? 0) + count,
      bytes: (prior?.bytes ?? 0) + bytes,
      checked: watermark,
    };
    more = !current.done && count === limit;
  }
  if (more) {
    if (!saved) return tooLarge;
    result.more = true;
    result.next = cursors.seal(scope, incarnation, saved);
  }
  return measured(result, room);
}

export function readChanges(
  index: SessionHistoryIndex,
  cursors: ChangeCursors,
  params: Params,
  context: HistoryReadContext,
  envelope: number,
  registration?: HistoryRegistration,
): HistoryRead<Changes> {
  const { hostId, sessionId, since, incarnation, limit = limits.changesBudgetEntries } = params;
  const scope: HistoryCursorScope = {
    hostId,
    sessionId,
    access: context.access,
    method: "changes",
  };
  const room = limits.pageBytes - envelope;
  const resume = (stream: string | null) => {
    if (typeof since === "number") return since;
    const opened = cursors.open(scope, stream, since);
    if (opened.status === "invalid") return { status: "invalid", reason: "cursor" } as const;
    return opened.status === "expired" ? expired : opened.position;
  };
  const coverage = context.expectedCoverageIdentity;
  const read = index.read(
    sessionId,
    (db, projection): HistoryRead<Changes> => {
      const start = resume(projection.incarnation);
      if (typeof start !== "number" && "status" in start) return start;
      if (projection.incarnation !== incarnation) return expired;
      return page(db, projection, scope, cursors, start, limit, room, context.childLinks);
    },
    coverage,
  );
  if (read.status === "ok") return read.value;
  if (read.status !== "empty") return { status: "sourceFailed", cause: read.status };
  const start = resume(null);
  if (typeof start !== "number") return "status" in start ? start : expired;
  const row = coverage && registration?.(sessionId, coverage);
  if (!coverage || !row) return { status: "sourceFailed", cause: "unavailable" };
  if (unpublishedIncarnation({ hostId, sessionId, ...row }, coverage) !== incarnation)
    return expired;
  return start === 0 ? measured(empty(0), room) : invalid;
}

/** A bounded recheck in the storage worker after the asynchronous read.
 * A newer publication on this stream is fine. It belongs to a later poll. */
export function verifyChanges(
  root: string,
  trust: { hostId: string; sessionId: string; expectedCoverageIdentity: string },
  incarnation: string,
  registration?: HistoryRegistration,
  observeJournal?: (identity: string) => void,
) {
  const { hostId, sessionId, expectedCoverageIdentity } = trust;
  const head = publishedHead(root, sessionId, observeJournal);
  if ("status" in head) return { status: "unavailable" } as const;
  if (head.coverage !== expectedCoverageIdentity) return { status: "denied" } as const;
  let current = head.incarnation;
  if (!current) {
    const row = registration?.(sessionId, head.coverage);
    if (!row) return { status: "denied" } as const;
    current = unpublishedIncarnation({ hostId, sessionId, ...row }, head.coverage);
  }
  return current === incarnation
    ? ({ status: "current", watermark: head.watermark } as const)
    : ({ status: "expired" } as const);
}
