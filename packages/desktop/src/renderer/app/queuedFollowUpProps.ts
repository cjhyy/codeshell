import type { Dispatch, RefObject, SetStateAction } from "react";
import { emptyComposerMetadata } from "../chat/composerMetadata";
import type { QueuedInputPreview } from "../chat/QueuedInputCard";
import type { QueuedItem } from "../queuedInput";
import type { ComposerDraftState, ComposerDraftsMap } from "./appUtils";
import type { useRunController } from "./useRunController";

type QueueActions = Pick<
  ReturnType<typeof useRunController>,
  | "copyQueueText"
  | "moveQueuedInputUp"
  | "resendUnconfirmedInput"
  | "clearActiveQueuedInput"
  | "removeActiveQueuedInput"
  | "recoveringQueuedInput"
  | "guideActiveQueuedInput"
>;

function emptyDraft(draft?: ComposerDraftState) {
  return !(
    draft?.text ||
    draft?.attachments.length ||
    draft?.metadata?.localFilePaths.length ||
    draft?.metadata?.inputReferences.length
  );
}

export function queuedFollowUpProps({
  items,
  controller,
  owner,
  activeBucketRef,
  draft,
  setDrafts,
}: {
  items: readonly QueuedItem[];
  controller: QueueActions;
  owner: string;
  activeBucketRef: RefObject<string>;
  draft: ComposerDraftState;
  setDrafts: Dispatch<SetStateAction<ComposerDraftsMap>>;
}) {
  // The Host returns only copyable text. A late answer must never replace a draft
  // edited while waiting, or land in the conversation selected in the meantime.
  async function copy(id: string) {
    const text = await controller.copyQueueText(id);
    if (!text || activeBucketRef.current !== owner) return;
    setDrafts((previous) => {
      if (!emptyDraft(previous[owner])) return previous;
      return {
        ...previous,
        [owner]: { text, attachments: [], metadata: emptyComposerMetadata(text) },
      };
    });
  }

  return {
    queuedInputCount: items.length,
    queuedInputItems: items.map(
      (item): QueuedInputPreview => ({
        text: item.displayText ?? item.text,
        attachments: item.attachments,
        unconfirmed: item.unconfirmed,
        otherSender: item.otherSender,
        paused: item.paused,
        rejected: item.rejected,
        removable: item.removable,
        retryable: item.retryable,
        hostQueued: item.hostQueued,
        held: item.held,
        copyText: item.copyable && emptyDraft(draft) ? () => copy(item.id) : undefined,
        moveUp:
          item.hostQueued && !item.held ? () => controller.moveQueuedInputUp(item.id) : undefined,
      }),
    ),
    onResendQueuedInput(index: number) {
      const item = items[index];
      if (item) controller.resendUnconfirmedInput(item.id);
    },
    onClearQueuedInput: controller.clearActiveQueuedInput,
    onRemoveQueuedInput(index: number) {
      const item = items[index];
      if (item) controller.removeActiveQueuedInput(item.id);
    },
    onGuideQueuedInput: controller.recoveringQueuedInput
      ? undefined
      : controller.guideActiveQueuedInput,
  };
}
