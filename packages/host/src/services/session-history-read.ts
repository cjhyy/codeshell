import { hasEvidence, turnFileSummary, turnFileWindow } from "./session-history-turn-files.js";
import {
  sessionItem,
  sessionItemLimits,
  sessionV3,
  type SessionItem,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import { readSessionHistoryRange, type HistoryRange } from "./session-history-detail.js";
import type { SessionHistoryIndex, SessionHistoryProjection } from "./session-history-index.js";
import {
  deferHistoryItemOutput,
  fitHistoryItem,
  historyJsonBytes,
} from "./session-history-item-size.js";
import {
  historyEnvelopeBytes,
  type HistoryRead,
  type HistoryReadContext,
} from "./session-history-pages.js";
import { readItemById } from "./session-history-queries.js";
import { withChildLink } from "./session-child-links.js";

type ItemsRead = SessionV3Result<"session-v2/items/read">;
type Projection = Extract<SessionHistoryProjection, { status: "ok" }>;
const EMPTY_BYTES = historyJsonBytes({ data: [], missing: [] });
const RANGE_KEY_BYTES = Buffer.byteLength(',"range":');

// 仅在缩减单条时预留范围头和一个完整字符。控制字符转义最多占 6 字节，
// end:false 比 true 多一个字节。实际读取时把所有剩余空间交给范围读取器。
function rangeReserve({ field, offset, imageIndex, updatedOrdinal }: HistoryRange): number {
  return historyJsonBytes({
    status: "ok",
    field,
    imageIndex,
    updatedOrdinal,
    offset,
    totalLength: Number.MAX_SAFE_INTEGER,
    text: "\0",
    end: false,
  });
}

/** 调用方已核实会话和访问域。一次读取只使用同一连接上本次成功投影的结果。 */
export function readSessionHistoryItems(
  index: SessionHistoryIndex,
  sessionsRoot: string,
  params: unknown,
  context: HistoryReadContext,
): HistoryRead<ItemsRead> {
  const parsed = sessionV3["session-v2/items/read"].params.safeParse(params);
  if (!parsed.success) return { status: "invalid", reason: "params" };
  const { hostId, sessionId, turnId, itemIds, range, filePage, imagePage } = parsed.data;
  const envelope = historyEnvelopeBytes(context);
  if (envelope === undefined) return { status: "invalid", reason: "context" };
  if (hostId !== context.hostId) return { status: "invalid", reason: "address" };
  // 扣除 JSON-RPC 信封的实际开销。不足时下面的各项核对都会得到 tooLarge。
  const resultBytes = sessionItemLimits.pageBytes - envelope;

  const query = (db: StorageDatabase, projection: Projection): HistoryRead<ItemsRead> => {
    const result: ItemsRead = { data: [], missing: [] };
    let bytes =
      EMPTY_BYTES + (range ? RANGE_KEY_BYTES : imagePage ? Buffer.byteLength(',"imagePage":') : 0);
    const itemBudget = resultBytes - bytes - (range ? rangeReserve(range) : 0);
    const cache = new Map<string, { item?: SessionItem; bytes: number }>();
    for (const itemId of itemIds) {
      let entry = cache.get(itemId);
      if (!entry) {
        let item = readItemById(db, sessionId, turnId, itemId)?.item;
        if (item) item = withChildLink(item, context.childLinks);
        if (item) {
          if (filePage) {
            if (
              item.type !== "fileChange" ||
              item.scope !== "turn" ||
              item.updatedOrdinal !== filePage.updatedOrdinal ||
              filePage.offset >=
                (item.files?.length ?? 0) +
                  (item.omissions?.length ?? 0) +
                  (item.trackedPaths?.length ?? 0) +
                  (item.toolCallIds?.length ?? 0)
            )
              return { status: "invalid", reason: "params" };
            const window = turnFileWindow(
              deferHistoryItemOutput(item) as typeof item,
              filePage.offset,
              itemBudget,
            );
            if (!window) return { status: "tooLarge", turnId, itemId };
            item = window;
          } else if (
            item.type === "fileChange" &&
            item.scope === "turn" &&
            (range || historyJsonBytes(item) > itemBudget)
          ) {
            item = hasEvidence(item) ? turnFileSummary(item) : deferHistoryItemOutput(item);
          }
          // 只有单条请求可缩减。批量按原条目计量，合计超限由客户端拆批。
          entry =
            itemIds.length === 1
              ? fitHistoryItem(item, itemBudget)
              : { item, bytes: historyJsonBytes(item) };
          if (!entry) return { status: "tooLarge", turnId, itemId };
          if (entry.bytes > itemBudget) return { status: "tooLarge", turnId };
          if (!sessionItem.safeParse(entry.item).success)
            throw new Error("Damaged Session history item");
        } else {
          entry = { bytes: historyJsonBytes(itemId) };
        }
        cache.set(itemId, entry);
      }
      if (entry.item) {
        if (result.data.length) bytes++;
        result.data.push(entry.item);
      } else {
        if (result.missing.length) bytes++;
        result.missing.push(itemId);
      }
      bytes += entry.bytes;
      if (bytes > resultBytes) return { status: "tooLarge", turnId };
    }

    if (range || imagePage) {
      const itemId = itemIds[0]!;
      const part = readSessionHistoryRange(
        db,
        sessionsRoot,
        projection,
        turnId,
        itemId,
        range ?? { field: "image", imagePage: imagePage! },
        resultBytes - bytes,
      );
      switch (part.status) {
        case "invalidParams":
          return { status: "invalid", reason: "params" };
        case "expired":
          return { status: "expired", code: -32021 };
        case "tooLarge":
          return { status: "tooLarge", turnId, itemId };
        case "damaged":
        case "unavailable":
          return { status: "sourceFailed", cause: part.status };
      }
      if (part.status === "ok") {
        if ("images" in part) result.imagePage = part;
        else result.range = part;
      } else if (imagePage) result.imagePage = part;
      else result.range = part;
      bytes += historyJsonBytes(part);
      if (bytes > resultBytes) return { status: "tooLarge", turnId, itemId };
    }
    return { status: "ok", result, bytes };
  };
  // 登记身份随这一次投影核对，批读和范围都只用它的结果。
  const read = index.read(sessionId, query, context.expectedCoverageIdentity);

  if (read.status === "ok") return read.value;
  return read.status === "empty"
    ? { status: "empty" }
    : { status: "sourceFailed", cause: read.status };
}
