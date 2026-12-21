import type { SessionItem, LargeText } from "@cjhyy/code-shell-core/session-v2";
import { address, emptyBatch, type History, type ChangeSet } from "./history.js";
import { bytes, type Notice } from "./protocol.js";

/** An overlay belongs to exactly one subscription. Unpublished item starts
 * from LiveOutput.speculative carry the previous committed ordinal. */
export class Overlay {
  batch: ChangeSet = emptyBatch();
  live: Map<string, SessionItem> = new Map();
  suppressed = new Map<string, number>();
  private staged = new Map<string, SessionItem>();
  private removed = new Set<string>();
  item(i: SessionItem, watermark: number, started: boolean) {
    const key = address(i);
    if (started && i.updatedOrdinal <= watermark) {
      this.live.set(key, i);
      return;
    }
    this.live.delete(key);
    this.suppressed.delete(key);
    this.removed.delete(key);
    this.staged.set(key, i);
    this.batch.items.push(i);
  }
  remove(turnId: string, itemId: string, removedOrdinal: number) {
    const key = address({ turnId, itemId });
    this.live.delete(key);
    this.suppressed.delete(key);
    this.staged.delete(key);
    this.removed.add(key);
    this.batch.removed.push({ turnId, itemId, removedOrdinal });
  }
  commit(history: History, watermark: number, full: (id: string) => boolean) {
    if (
      watermark < history.watermark ||
      this.batch.turns.some((t) => t.updatedOrdinal > watermark) ||
      this.batch.items.some((i) => i.updatedOrdinal > watermark) ||
      this.batch.removed.some((i) => i.removedOrdinal > watermark)
    )
      return false;
    history.apply(this.batch, full);
    history.watermark = watermark;
    this.staged.clear();
    this.removed.clear();
    this.batch = emptyBatch();
    return true;
  }
  // Return false only when a single, addressed history repair is needed.
  delta(event: Notice, history: History, repaired = false) {
    if (!("itemId" in event.params)) return true;
    const k = address(event.params);
    if (this.removed.has(k) || history.removed.has(k)) return true;
    const staged = this.staged.get(k),
      persisted = history.items.get(k);
    const base =
      staged && (!persisted || staged.updatedOrdinal > persisted.updatedOrdinal)
        ? staged
        : persisted;
    const i = this.live.get(k) ?? base;
    const addressed = repaired || this.live.has(k);
    if (!i) return false;
    if (i.status !== "inProgress") return true;
    switch (event.method) {
      case "session-v2/item/toolCall/argsDelta":
        if (
          [
            "commandExecution",
            "fileChange",
            "fileRead",
            "search",
            "webSearch",
            "mcpToolCall",
            "toolCall",
            "question",
          ].includes(i.type)
        )
          this.live.set(k, { ...i, args: event.params.args } as SessionItem);
        return true;
      case "session-v2/item/fileChange/patchUpdated": {
        const { path, diff } = event.params;
        if (i.type !== "fileChange" || !i.files?.some((f) => f.path === path)) return false;
        this.live.set(k, {
          ...i,
          files: i.files.map((f) =>
            f.path === path ? { ...f, diff, diffDeferred: undefined } : f,
          ),
        });
        return true;
      }
      case "session-v2/item/commandExecution/outputDelta": {
        if (i.type !== "commandExecution" || i.withheld) return true;
        const { offset, delta, suppressedBytes } = event.params;
        if (suppressedBytes !== undefined) this.suppressed.set(k, suppressedBytes);
        if (!delta) return true;
        const result = append(i.result ?? { text: "" }, delta, offset, addressed);
        if (!result) return false;
        this.live.set(k, { ...i, result });
        return true;
      }
      case "session-v2/item/agentMessage/delta":
      case "session-v2/item/reasoning/delta": {
        if (
          i.type !==
          (event.method === "session-v2/item/reasoning/delta" ? "reasoning" : "agentMessage")
        )
          return true;
        const text = append(i.text, event.params.delta, event.params.offset, addressed);
        if (!text) return false;
        this.live.set(k, { ...i, text });
        return true;
      }
      default:
        return true;
    }
  }
}
const fieldLimit = 64 * 1024;
const measured = new WeakMap<LargeText, number>();
function prefix(text: string, room: number) {
  let end = 0;
  for (const point of text) {
    room -= bytes(point);
    if (room < 0) break;
    end += point.length;
  }
  return text.slice(0, end);
}
function highAtEnd(text: string) {
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff;
}
// A summary may be shorter than the indexed preview. Ask for it once.
// When history itself is truncated, offsets still address the full string.
function append(
  field: LargeText,
  delta: string,
  offset: number,
  addressed: boolean,
): LargeText | undefined {
  const held = field.utf16Length ?? field.totalLength ?? field.text.length;
  if (offset > held || (field.truncated && !addressed && offset > field.text.length)) return;
  const fresh = delta.slice(held - offset);
  if (!fresh) return field;
  const first = fresh.charCodeAt(0);
  const high = field.truncated ? field.trailingHighSurrogate : highAtEnd(field.text);
  const pair = high && first >= 0xdc00 && first <= 0xdfff;
  const prior = field.totalLength ?? measured.get(field) ?? bytes(field.text);
  const totalLength = prior + bytes(fresh) - (pair ? 2 : 0);
  if (!field.truncated && totalLength <= fieldLimit) {
    const result = { text: field.text + fresh };
    measured.set(result, totalLength);
    return result;
  }
  let text = field.text;
  if (!field.truncated) {
    if (pair) text = text.slice(0, -1) + prefix(text.slice(-1) + fresh, fieldLimit - prior + 3);
    else text += prefix(fresh, fieldLimit - prior);
  }
  const units = held + fresh.length;
  return {
    text,
    truncated: true,
    totalLength,
    ...(units !== totalLength && { utf16Length: units }),
    ...(highAtEnd(fresh) && { trailingHighSurrogate: true as const }),
  };
}
