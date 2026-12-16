import { isDeepStrictEqual } from "node:util";
import { displayHistoryFile, itemHistoryAttachments } from "@cjhyy/code-shell-core/internal";
import type { SqlValue, StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  sessionAttachmentParamsV3,
  sessionItem,
  type SessionAttachmentParamsV3,
} from "@cjhyy/code-shell-core/session-v2";
import type { SessionHistoryProjection } from "./session-history-index.js";
import type { HistoryAttachmentFile } from "./session-history-store.js";

type Projection = Extract<SessionHistoryProjection, { status: "ok" }>;
type Resolution =
  | { status: "ok"; file: HistoryAttachmentFile }
  | { status: "invalid" | "denied" | "expired" | "missing" | "damaged" };

const digest = /^[a-f0-9]{64}$/;

function validBoundary({ incarnation, head, watermark, archivedThrough }: Projection): boolean {
  // Both pending: and verifying: checkpoints are unusable, even if passed back verbatim.
  return (
    digest.test(incarnation) &&
    Number.isSafeInteger(watermark) &&
    watermark >= 0 &&
    watermark === head?.sequence &&
    Number.isSafeInteger(head.offset) &&
    head.offset >= 0 &&
    digest.test(head.hash) &&
    Number.isSafeInteger(archivedThrough) &&
    archivedThrough >= 0
  );
}

function decode(value: SqlValue): unknown {
  if (typeof value !== "string") return;
  try {
    return JSON.parse(value);
  } catch {
    return;
  }
}

function verifiedUserMessage(row: Record<string, SqlValue>, watermark: number) {
  // Read the stored JSON itself. historyItemOf would overwrite mismatched fields.
  const item = sessionItem.safeParse(decode(row.json)).data;
  if (
    item?.type !== "userMessage" ||
    item.turnId !== row.turnId ||
    item.itemId !== row.itemId ||
    (item.clientMessageId !== undefined && item.clientMessageId !== item.itemId) ||
    item.parentItemId !== undefined ||
    row.parentItemId !== null ||
    item.source.agentId !== undefined ||
    (item.authority !== undefined && item.authority !== "user") ||
    item.status !== "completed" ||
    item.status !== row.status
  )
    return;
  if (
    item.ordinal !== row.ordinal ||
    item.ordinalInFrame !== row.ordinalInFrame ||
    item.updatedOrdinal !== row.updatedOrdinal ||
    item.ordinal < 1 ||
    item.ordinal > item.updatedOrdinal ||
    item.updatedOrdinal > watermark ||
    (item.startedAt ?? null) !== row.startedAt ||
    (item.completedAt ?? null) !== row.completedAt
  )
    return;
  return item;
}

/**
 * The caller authorizes the Session and projects it immediately before this lookup.
 * Only readSessionAttachment may consume the result. Its leaf and digest stay private.
 */
export function resolveSessionHistoryAttachment(
  db: StorageDatabase,
  projection: Projection,
  expectedHostId: string,
  params: SessionAttachmentParamsV3,
): Resolution {
  const parsed = sessionAttachmentParamsV3.safeParse(params);
  if (!parsed.success) return { status: "invalid" };
  const { hostId, sessionId, turnId, itemId, attachmentId } = parsed.data;
  if (projection?.status !== "ok") return { status: "expired" };
  if (hostId !== expectedHostId || sessionId !== projection.sessionId) return { status: "denied" };
  if (!validBoundary(projection)) return { status: "expired" };

  // One snapshot, two primary keys. A missing checkpoint and a missing item are distinct.
  const { head, watermark, incarnation, archivedThrough } = projection;
  const row = db.get(
    `SELECT i.turnId, i.itemId, i.parentItemId, i.type, i.status,
            i.ordinal, i.ordinalInFrame, i.updatedOrdinal, i.startedAt, i.completedAt,
            CASE WHEN i.type = 'userMessage' THEN i.json END AS json, i.attachmentRefs
       FROM projection_state p
       LEFT JOIN items i ON i.sessionId = p.sessionId AND i.turnId = ? AND i.itemId = ?
      WHERE p.sessionId = ? AND p.incarnation = ? AND p.nextSequence = ?
        AND p.nextOffset = ? AND p.hash = ? AND p.archivedThrough = ?`,
    [
      turnId,
      itemId,
      sessionId,
      incarnation,
      watermark + 1,
      head.offset,
      head.hash,
      archivedThrough,
    ],
  );
  if (!row) return { status: "expired" };
  if (row.itemId === null) return { status: "missing" };
  if (row.type !== "userMessage")
    return { status: row.attachmentRefs === null ? "missing" : "damaged" };

  const item = verifiedUserMessage(row, watermark);
  if (!item || item.turnId !== turnId || item.itemId !== itemId) return { status: "damaged" };
  const shown = item.attachments;
  if (row.attachmentRefs === null) return { status: shown?.length ? "damaged" : "missing" };
  const input = itemHistoryAttachments({ text: "", files: decode(row.attachmentRefs) });
  // The fold binds refs in display order. Validate the entire list before selecting any file.
  if (!input || !shown?.length || !isDeepStrictEqual(input.files.map(displayHistoryFile), shown))
    return { status: "damaged" };
  const at = shown.findIndex((file) => file.attachmentId === attachmentId);
  if (at < 0) return { status: "missing" };
  return { status: "ok", file: { ...input.files[at], name: shown[at].name } };
}
