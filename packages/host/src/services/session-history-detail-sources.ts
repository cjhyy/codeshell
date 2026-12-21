import { createHash } from "node:crypto";
import {
  historyBlockIndex,
  type OutputStreamPosition,
  type ArchivedFoldOp,
} from "@cjhyy/code-shell-core/internal";
import {
  sessionItemLimits,
  type ItemPatch,
  type LargeText,
  type SessionItem,
  type SessionV3Params,
} from "@cjhyy/code-shell-core/session-v2";

export type HistoryRange = NonNullable<SessionV3Params<"session-v2/items/read">["range"]>;
type Field = HistoryRange["field"];

/** Physical records (after, through]. Only the first event may overlap the
 * previous stream. Skip is in UTF-16 units, exactly like appendItem.offset. */
type Run = [after: number, through: number, skip: number];
export type FieldSource =
  | { at: number; block?: number; from?: OutputStreamPosition }
  | { prefix: number; runs: Run[] };
export type DetailSources = Partial<Record<Field, FieldSource | "archived">>;

/** The journal chain authenticates events, not which of two co-located
 * fields this row selected. Checksum only the address and selectors, once
 * per stored row. This detects index damage, not a malicious SQLite writer. */
export function sourceChecksum(
  sessionId: string,
  turnId: string,
  itemId: string,
  sources: DetailSources,
): string {
  return createHash("sha256")
    .update(JSON.stringify([sessionId, turnId, itemId, sources]))
    .digest("base64url")
    .slice(0, 22);
}

type ItemOp = Extract<ArchivedFoldOp, { op: "upsertItem" | "patchItem" | "appendItem" }>;

function appendSource(
  source: FieldSource | undefined,
  before: LargeText,
  after: LargeText,
  op: Extract<ItemOp, { op: "appendItem" }>,
  start: number,
): FieldSource | undefined {
  if (before === after) return source; // fully replayed delta
  if (!after.truncated) {
    // An exact-fit high surrogate may drop out of the preview when its low
    // half arrives. Remember only that unit's location across the transaction.
    const last = op.delta.charCodeAt(op.delta.length - 1);
    if (
      last < 0xd800 ||
      last > 0xdbff ||
      Buffer.byteLength(after.text) !== sessionItemLimits.largeField
    )
      return;
    return {
      prefix: after.text.length - 1,
      runs: [[start, op.updatedOrdinal, op.delta.length - 1]],
    };
  }
  // No selector after archive restore means some necessary text is already lost.
  if (!source && (before.truncated || before.text.length > after.text.length)) return;
  const held = before.utf16Length ?? before.totalLength ?? before.text.length;
  const skip = held - op.offset;
  // The old, complete prefix is still in the item's preview. From the first
  // overflow onwards mutate this row's own runs, never copy the accumulated list.
  const deltas = source && "runs" in source ? source : { prefix: held, runs: [] as Run[] };
  const tail = deltas.runs.at(-1);
  if (tail && tail[1] === start && !skip) tail[1] = op.updatedOrdinal;
  else deltas.runs.push([start, op.updatedOrdinal, skip]);
  return deltas;
}

/** Called only for an operation that applyHistoryArchiveOps actually applied.
 * A patch preserves the object identity of each untouched field, even across
 * a receipt transfer. Use the surviving field, including clear/override order. */
export function updateDetailSources(
  op: ItemOp,
  from: OutputStreamPosition,
  previous: SessionItem | undefined,
  current: SessionItem,
  prior?: DetailSources,
  receipt?: DetailSources,
): DetailSources | undefined {
  const before = previous as ItemPatch | undefined;
  const after = current as ItemPatch;
  const sources = op.op === "upsertItem" ? {} : (prior ?? {});
  if (op.op === "appendItem") {
    const source = appendSource(
      sources.text === "archived" ? undefined : sources.text,
      before!.text!,
      after.text!,
      op,
      from.sequence,
    );
    if (source) sources.text = source;
    else delete sources.text;
  } else {
    const fields = op.op === "upsertItem" ? after : op.fields;
    if (op.op === "upsertItem" || before?.images !== after.images || after.withheld) {
      delete sources.image;
      if (after.images && !after.withheld && fields.images === after.images)
        sources.image = { at: current.updatedOrdinal, from };
    }
    for (const field of [
      "text",
      "args",
      "command",
      "result",
      "error",
      "action",
      "objective",
      "gaps",
      "openQuestion",
      "waitingForUser",
      "transferSummary",
      "answer",
    ] as const) {
      const value = after[field];
      if (op.op === "patchItem" && before?.[field] === value) continue;
      delete sources[field];
      if (!value || !("truncated" in value) || !value.truncated) continue;
      if ((field === "result" || field === "error") && after.withheld) continue;
      if (fields[field] === value) {
        const block = field === "text" ? historyBlockIndex(after.text!) : undefined;
        sources[field] = { at: current.updatedOrdinal, ...(block !== undefined ? { block } : {}) };
      } else if (op.op === "patchItem" && op.receiptFrom) {
        // After rebuild the receipt may exist only in the archive, even if
        // the receiving item was created entirely in retained records.
        sources[field] = receipt?.[field] ?? "archived";
      }
    }
    if (op.op === "upsertItem" || before?.files !== after.files) {
      delete sources.diff;
      // All files in a turn diff are replaced together, in original order.
      if (after.files?.some((file) => file.diffDeferred || file.diff?.truncated))
        sources.diff = { at: current.updatedOrdinal };
    }
  }
  return Object.keys(sources).length ? sources : undefined;
}
