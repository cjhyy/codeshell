import type { SessionV3Result } from "@cjhyy/code-shell-core/session-v2";
import type { HistoryRange } from "./session-history-detail-sources.js";

type Range = NonNullable<SessionV3Result<"session-v2/items/read">["range"]>;
export type HistoryRangeResult =
  | Range
  | {
      status: "invalidParams" | "tooLarge" | "expired" | "damaged" | "unavailable";
      reason: string;
    };

export const invalidRange = (): HistoryRangeResult => ({
  status: "invalidParams",
  reason:
    "Expected a UTF-8 range starting on a character boundary with room for the next character",
});
export const damaged = (): HistoryRangeResult => ({
  status: "damaged",
  reason: "The indexed field does not match its journal source",
});
const tooLarge = (): HistoryRangeResult => ({
  status: "tooLarge",
  reason: "The range cannot fit in the remaining response budget",
});

const encodedSize = (value: Range) => Buffer.byteLength(JSON.stringify(value));
export function unavailableField(
  status: "missing" | "withheld" | "archived",
  budget: number,
): HistoryRangeResult {
  return encodedSize({ status }) <= budget ? { status } : tooLarge();
}

function boundary(bytes: Buffer, end: number): number {
  while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  return end;
}

// JSON.stringify escapes ASCII controls, quotes and backslashes. All other
// bytes of a well-formed UTF-8 string cost one byte each, including CJK.
function escapedWidth(byte: number): number {
  if (byte >= 32) return byte === 34 || byte === 92 ? 2 : 1;
  return (byte >= 8 && byte <= 10) || byte === 12 || byte === 13 ? 2 : 6;
}

/** Keep only the requested window and one lookahead byte. UTF-16 halves
 * may come from different events, even on opposite sides of a takeover. */
export class HistoryRangeWindow {
  private readonly bytes: Buffer;
  private total = 0;
  private high = "";

  constructor(private readonly range: HistoryRange) {
    this.bytes = Buffer.alloc(range.length + 1);
  }

  append(part: string): void {
    if (!part) return;
    // The verified image block is ASCII. Copy just this window instead of
    // allocating another full image buffer on every continuation.
    if (this.range.field === "image") {
      const { offset } = this.range;
      this.bytes.write(part.slice(offset, offset + this.bytes.length), "ascii");
      this.total = part.length;
      return;
    }
    const text = this.high + part;
    const last = text.charCodeAt(text.length - 1);
    this.high = last >= 0xd800 && last <= 0xdbff ? text.slice(-1) : "";
    this.consume(this.high ? text.slice(0, -1) : text);
  }

  private consume(text: string): void {
    const start = this.range.offset - this.total;
    const length = Buffer.byteLength(text);
    if (start < length && start + this.bytes.length > 0)
      Buffer.from(text).copy(this.bytes, Math.max(0, -start), Math.max(0, start));
    this.total += length;
  }

  finish(budget: number, expected?: number): HistoryRangeResult {
    if (this.high) this.consume(this.high);
    const { field, offset, length } = this.range;
    if (expected !== undefined && this.total !== expected) return damaged();
    if (offset > this.total || (this.bytes[0]! & 0xc0) === 0x80) return invalidRange();
    const count = boundary(this.bytes, Math.min(length, this.total - offset));
    if (!count && offset !== this.total) return invalidRange();
    const result = {
      status: "ok" as const,
      field,
      ...(field === "image"
        ? { imageIndex: this.range.imageIndex, updatedOrdinal: this.range.updatedOrdinal }
        : {}),
      offset,
      totalLength: this.total,
      text: this.bytes.toString("utf8", 0, count),
      end: offset + count === this.total,
    };
    if (encodedSize(result) <= budget) return result;
    // A shortened response has end:false, one byte longer than end:true.
    let left = budget - encodedSize({ ...result, text: "", end: false });
    let take = 0;
    while (take < count && (left -= escapedWidth(this.bytes[take]!)) >= 0) take++;
    take = boundary(this.bytes, take);
    if (!take) return tooLarge();
    return { ...result, text: this.bytes.toString("utf8", 0, take), end: false };
  }
}
