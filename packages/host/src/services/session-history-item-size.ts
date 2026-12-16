/**
 * Making one indexed item fit a response, without changing the stored row.
 *
 *   const lean = deferHistoryItemOutput(item);         // `deferOutput`: bodies out, lengths in
 *   const fitted = fitHistoryItem(lean, maxBytes);     // undefined: say "too large", never cut silently
 *
 * Sizes are UTF-8 bytes of the JSON that leaves the Host, escapes included.
 * A reduction only ever
 *  - shortens a large text to a whole-character preview that keeps the full
 *    original length (`truncated`, `totalLength`),
 *  - replaces a per-file diff with `diffDeferred`,
 *  - keeps a prefix of whole files or tasks and sets `filesTruncated` /
 *    `tasksTruncated`.
 * Ids, paths, counts and status are never shortened. Both functions return new
 * objects; the item passed in is not modified.
 */
import {
  boundedText,
  type LargeText,
  type SessionItem,
  type SessionItemType,
} from "@cjhyy/code-shell-core/session-v2";

/** UTF-8 bytes of `value` as JSON. */
export function historyJsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** What a reduced large field still shows. The rest is read by range. */
const PREVIEW_BYTES = 2048;
const LARGE_TEXT_FIELDS = [
  "text",
  "result",
  "error",
  "command",
  "action",
  "answer",
  "objective",
  "gaps",
  "waitingForUser",
  "openQuestion",
  "transferSummary",
] as const;
const TOOL_TYPES: ReadonlySet<SessionItemType> = new Set([
  "commandExecution",
  "fileChange",
  "fileRead",
  "search",
  "webSearch",
  "mcpToolCall",
  "toolCall",
]);
const LISTS = [
  ["files", "filesTruncated"],
  ["tasks", "tasksTruncated"],
] as const;

type Fields = Record<string, unknown>;
type ChangedFile = { diff?: LargeText; diffDeferred?: true };

/** The first whole characters of a field, with the lengths of all of it. */
function previewText(field: LargeText, limit: number): LargeText {
  if (Buffer.byteLength(field.text) <= limit) return field;
  const cut = boundedText(field.text, limit);
  // A field the index already cut knows lengths its preview no longer shows.
  return field.truncated ? { ...field, text: cut.text } : cut;
}

function withoutDiffs(files: readonly ChangedFile[]): ChangedFile[] {
  return files.map(({ diff, ...file }) => (diff ? { ...file, diffDeferred: true } : file));
}

/**
 * `deferOutput`: a tool's result and per-file diffs are left out and marked
 * (an empty preview with the full length, `diffDeferred`). Commands, arguments,
 * status, errors, questions, approvals and messages are what a list shows and stay.
 */
export function deferHistoryItemOutput(item: SessionItem): SessionItem {
  if (!TOOL_TYPES.has(item.type)) return item;
  const next: Fields = { ...item };
  if (next.result) next.result = previewText(next.result as LargeText, 0);
  if (Array.isArray(next.files)) next.files = withoutDiffs(next.files);
  return next as SessionItem;
}

/**
 * The item itself when it fits `maxBytes`, otherwise its reduced form, or
 * `undefined` when no permitted reduction makes it fit.
 */
export function fitHistoryItem(
  item: SessionItem,
  maxBytes: number,
): { item: SessionItem; bytes: number } | undefined {
  let bytes = historyJsonBytes(item);
  if (bytes <= maxBytes) return { item, bytes };

  let reduced: Fields = { ...item };
  for (const name of LARGE_TEXT_FIELDS) {
    const field = reduced[name] as LargeText | undefined;
    if (field && typeof field.text === "string") reduced[name] = previewText(field, PREVIEW_BYTES);
  }
  const args = reduced.args as { preview?: string } | undefined;
  if (typeof args?.preview === "string")
    reduced.args = { ...args, preview: boundedText(args.preview, PREVIEW_BYTES).text };
  if (Array.isArray(reduced.files)) reduced.files = withoutDiffs(reduced.files);
  bytes = historyJsonBytes(reduced);

  for (const [list, flag] of LISTS) {
    const entries = reduced[list];
    if (bytes <= maxBytes || !Array.isArray(entries)) continue;
    const kept: unknown[] = [];
    let used = historyJsonBytes({ ...reduced, [list]: kept, [flag]: true });
    for (const entry of entries) {
      const size = historyJsonBytes(entry) + (kept.length ? 1 : 0);
      if (used + size > maxBytes) break;
      kept.push(entry);
      used += size;
    }
    reduced = { ...reduced, [list]: kept, [flag]: true };
    bytes = used;
  }
  return bytes <= maxBytes ? { item: reduced as SessionItem, bytes } : undefined;
}
