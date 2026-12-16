import {
  displayHistoryFile,
  itemHistoryAttachments,
  type HistoryAttachmentFile,
} from "./history-attachments.js";
import { foldEvent, type FoldInput, type FoldOp, type FoldState } from "./item-fold/index.js";

export { historyBlockIndex, historyDetailField } from "./item-fold/detail.js";
export {
  displayHistoryFile,
  historyAttachmentInput,
  itemHistoryAttachments,
  parseHistoryAttachmentInput,
  type HistoryAttachmentInput,
} from "./history-attachments.js";

/** Host-only. Session identity comes from the containing journal or archive. */
export interface HistoryAttachmentRef {
  turnId: string;
  itemId: string;
  file: HistoryAttachmentFile;
}

export interface HistoryFoldBatch {
  ordinal: number;
  ops: FoldOp[];
  attachmentRefs: HistoryAttachmentRef[];
}

/**
 * Fold exactly once. Only the user upsert emitted by this call can bind files.
 * Replacement/removal of the item replaces/removes its references as well.
 */
export function foldHistoryEvent(state: FoldState, input: FoldInput): HistoryFoldBatch {
  const ops = foldEvent(state, input);
  const { event, ordinal } = input;
  const attachmentRefs: HistoryAttachmentRef[] = [];
  if (event.type === "session_user_message" || event.type === "steer_injected") {
    for (const op of ops) {
      if (op.op !== "upsertItem" || op.item.type !== "userMessage" || !op.item.attachments)
        continue;
      const { turnId, itemId, attachments } = op.item;
      const files = itemHistoryAttachments(event.historyAttachments)?.files;
      for (const { attachmentId } of attachments) {
        const file = files?.find((candidate) => candidate.attachmentId === attachmentId);
        if (!file) throw new Error("Missing file for folded user attachment");
        attachmentRefs.push({ turnId, itemId, file });
      }
    }
  }
  return { ordinal, ops, attachmentRefs };
}

/** Validate a complete one-to-one binding before exposing even a tentative archive batch. */
export function validHistoryAttachmentRefs(
  ordinal: number,
  ops: readonly FoldOp[],
  refs: unknown,
): refs is HistoryAttachmentRef[] {
  if (!Array.isArray(refs)) return false;
  let index = 0;
  for (const op of ops) {
    if (op.op !== "upsertItem" || op.item.type !== "userMessage") continue;
    const { turnId, itemId, attachments } = op.item;
    if (attachments === undefined) continue;
    if (
      !Array.isArray(attachments) ||
      op.item.ordinal !== ordinal ||
      typeof turnId !== "string" ||
      !turnId ||
      typeof itemId !== "string" ||
      !itemId
    )
      return false;
    const owned = refs.slice(index, index + attachments.length);
    const input = itemHistoryAttachments({ text: "", files: owned.map((ref) => ref?.file) });
    if (!input || owned.length !== attachments.length) return false;
    for (const [i, file] of input.files.entries()) {
      const ref = owned[i];
      if (ref.turnId !== turnId || ref.itemId !== itemId || Object.keys(ref).length !== 3)
        return false;
      const display = displayHistoryFile(file);
      const itemFile = attachments[i];
      if (
        !itemFile ||
        Object.keys(itemFile).length !== Object.keys(display).length ||
        Object.entries(display).some(([field, value]) => itemFile[field] !== value)
      )
        return false;
    }
    index += owned.length;
  }
  return index === refs.length;
}
