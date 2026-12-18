import {
  historyDetailField,
  readPublishedOutputStream,
  type OutputStreamEvent,
} from "@cjhyy/code-shell-core/internal";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  sessionItemLimits,
  sessionV3Methods,
  type ItemPatch,
  type SessionItem,
} from "@cjhyy/code-shell-core/session-v2";
import type { SessionHistoryProjection } from "./session-history-index.js";
import type { HistoryDetailStart, HistoryPosition } from "./session-history-store.js";
import {
  sourceChecksum,
  type FieldSource,
  type HistoryRange,
} from "./session-history-detail-sources.js";
import {
  damaged,
  HistoryRangeWindow,
  invalidRange,
  unavailableField,
  type HistoryRangeResult,
} from "./session-history-detail-range.js";

export type { HistoryRange, HistoryRangeResult };

type CurrentProjection = Extract<SessionHistoryProjection, { status: "ok" }>;
const expired = (): HistoryRangeResult => ({
  status: "expired",
  reason: "The Session history projection is no longer current",
});

function same(a: HistoryPosition, b: HistoryPosition): boolean {
  return a.sequence === b.sequence && a.offset === b.offset && a.hash === b.hash;
}

interface SelectedField {
  text?: string;
  totalLength?: number;
}

function select(
  item: SessionItem,
  { field, path, imageIndex }: HistoryRange,
): SelectedField | "missing" | "withheld" {
  const fields = item as ItemPatch;
  if ((field === "result" || field === "error") && fields.withheld) return "withheld";
  if (field === "image") {
    if (fields.withheld) return "withheld";
    const image = fields.images?.[imageIndex!];
    return image ? { totalLength: image.totalLength } : "missing";
  }
  if (field === "diff") {
    if (item.type !== "fileChange" || !item.files || !path) return "missing";
    const file = item.files.find((file) => file.path === path);
    if (!file || (!file.diff && !file.diffDeferred)) return "missing";
    return {
      text: file.diff?.truncated ? undefined : file.diff?.text,
      totalLength: file.diff?.totalLength,
    };
  }
  if (field === "args") {
    const args = fields.args;
    if (!args) return "missing";
    return "value" in args
      ? { text: JSON.stringify(args.value) }
      : { totalLength: args.totalLength };
  }
  const value = fields[field];
  if (!value) return "missing";
  return value.truncated ? { totalLength: value.totalLength } : { text: value.text };
}

/** One cursor over the effective writes. Other events in the same physical
 * interval are still verified, but never contribute any bytes. */
function selector(
  source: FieldSource,
  item: SessionItem,
  range: HistoryRange,
  field: SelectedField,
  window: HistoryRangeWindow,
) {
  let valid = true;
  let next = 0;
  if ("runs" in source) {
    if (
      range.field !== "text" ||
      (item.type !== "agentMessage" && item.type !== "reasoning") ||
      !Number.isSafeInteger(source.prefix) ||
      source.prefix < 0 ||
      source.prefix > item.text.text.length
    )
      return;
    window.append(item.text.text.slice(0, source.prefix));
  }
  return {
    consume({ event, from, through }: OutputStreamEvent) {
      if (!valid) return;
      if ("at" in source) {
        if (through.sequence !== source.at) return;
        const text = historyDetailField(
          event,
          item,
          range.field,
          range.imageIndex ?? source.block,
          range.path,
        );
        if (typeof text !== "string") valid = false;
        else window.append(text);
        next++;
        return;
      }
      const run = source.runs[next];
      if (!run || through.sequence <= run[0]) return;
      const skip = from.sequence === run[0] ? run[2] : 0;
      if (
        from.sequence < run[0] ||
        through.sequence > run[1] ||
        event.type !== (item.type === "reasoning" ? "thinking_delta" : "text_delta") ||
        !Number.isSafeInteger(skip) ||
        skip < 0 ||
        skip >= event.text.length
      ) {
        valid = false;
        return;
      }
      window.append(event.text.slice(skip));
      if (through.sequence === run[1]) next++;
    },
    complete: () => valid && next > 0 && next === ("at" in source ? 1 : source.runs.length),
  };
}

interface DetailRow {
  json: string;
  detailFrom: string | null;
  detailThrough: string | null;
}

/**
 * Call immediately after a successful project in the owning storage worker.
 * The budget is the remaining bytes for JSON.stringify(result.range), after
 * the caller reserves its envelope, data and missing. Only v3 statuses belong
 * on the wire. Other statuses are internal failures for the caller to handle.
 */
export function readSessionHistoryRange(
  db: StorageDatabase,
  sessionsRoot: string,
  projection: CurrentProjection,
  turnId: string,
  itemId: string,
  range: HistoryRange,
  budget: number = sessionItemLimits.pageBytes,
): HistoryRangeResult {
  if (
    !range ||
    !sessionV3Methods["session-v2/items/read"].params.shape.range.safeParse(range).success ||
    (range.field === "diff") !== (range.path !== undefined) ||
    !Number.isSafeInteger(budget)
  )
    return invalidRange();
  const { sessionId, incarnation, head, floor } = projection;
  if (
    projection.status !== "ok" ||
    projection.watermark !== head.sequence ||
    !db.get(
      `SELECT 1 FROM projection_state WHERE sessionId=? AND incarnation=? AND nextSequence=?
      AND nextOffset=? AND hash=? AND archivedThrough=?`,
      [
        sessionId,
        incarnation,
        head.sequence + 1,
        head.offset,
        head.hash,
        projection.archivedThrough,
      ],
    )
  )
    return expired();
  const row = db.get<DetailRow>(
    "SELECT json, detailFrom, detailThrough FROM items WHERE sessionId=? AND turnId=? AND itemId=?",
    [sessionId, turnId, itemId],
  );
  if (!row) return unavailableField("missing", budget);
  try {
    const item = JSON.parse(row.json) as SessionItem;
    if (item.itemId !== itemId || item.turnId !== turnId || item.updatedOrdinal > head.sequence)
      return damaged();
    if (range.field === "image" && range.updatedOrdinal !== item.updatedOrdinal)
      return invalidRange();
    const field = select(item, range);
    if (typeof field === "string") return unavailableField(field, budget);
    const window = new HistoryRangeWindow(range);
    if (field.text !== undefined) {
      window.append(field.text);
      return window.finish(budget);
    }
    if (row.detailFrom === null && row.detailThrough === null)
      return unavailableField("archived", budget);
    if (!row.detailFrom || !row.detailThrough) return damaged();
    const start = JSON.parse(row.detailFrom) as HistoryDetailStart;
    const through = JSON.parse(row.detailThrough) as HistoryPosition;
    if (through.sequence !== item.updatedOrdinal || start.sequence >= through.sequence)
      return damaged();
    if (
      start.sources &&
      start.sourceHash !== sourceChecksum(sessionId, turnId, itemId, start.sources)
    )
      return damaged();
    const source = start.sources?.[range.field];
    if (through.sequence <= floor.sequence || source === "archived" || (!source && start.partial))
      return unavailableField("archived", budget);
    if (!source) return damaged();
    const after = "at" in source ? source.at - 1 : source.runs[0]![0];
    if (after < start.sequence) return damaged();
    if (after < floor.sequence) return unavailableField("archived", budget);
    // Image continuations start at the exact result boundary, even when
    // several physical records or a rotation separate it from the launch.
    const position =
      range.field === "image"
        ? "at" in source && source.from
        : start.sequence < floor.sequence
          ? floor
          : start;
    if (!position || position.sequence < start.sequence || position.sequence > after)
      return damaged();
    if (position.sequence < floor.sequence) return unavailableField("archived", budget);
    const reader = selector(source, item, range, field, window);
    if (!reader) return damaged();
    const read = readPublishedOutputStream(
      sessionsRoot,
      sessionId,
      { after: { incarnation, position }, through },
      reader.consume,
    );
    if (read.status === "restart" || read.status === "changed") return expired();
    if (read.status !== "ok")
      return { status: read.status === "damaged" ? "damaged" : "unavailable", reason: read.reason };
    if (!same(read.published, head) || !same(read.floor, floor)) return expired();
    if (
      !read.complete ||
      !same(read.next, through) ||
      !same(read.from, position) ||
      !reader.complete()
    )
      return damaged();
    return window.finish(budget, field.totalLength);
  } catch {
    // Corrupt private positions or malformed payloads are never client errors.
    return damaged();
  }
}
