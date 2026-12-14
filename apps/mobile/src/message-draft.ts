import { phoneTranslate, type PhoneTranslate } from "./phone-messages";
import {
  MOBILE_MAX_ATTACHMENTS,
  MOBILE_MAX_ATTACHMENT_TOTAL_BYTES,
  type MobileComposerAttachment,
} from "@codeshell/web/lib/mobileAttachments";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";

type SendOptions = Pick<
  Parameters<RemoteApp["sendChat"]>[0],
  "modelKey" | "nativeConnectionId" | "permissionMode"
>;

export interface PhoneAttachment extends MobileComposerAttachment {
  previewUri?: string;
  fullImage?: () => Promise<string>;
  dispose?(): void;
}

export type PhoneModelChoice =
  | { kind: "native"; id: string; label: string }
  | { kind: "external"; id: string; label: string };

/** Owned by one conversation for as long as the phone stays connected to this Host. */
export class MobileMessageDraft {
  text = "";
  sending = false;
  attachments: PhoneAttachment[] = [];
  // Only this conversation’s recent locally picked thumbnails. Host paths never become image URLs.
  readonly sentPreviews = new Map<
    string,
    { name: string; uri?: string; fullImage?: () => Promise<string>; size: number }[]
  >();
  private revision = 0;
  model?: PhoneModelChoice;
  private uncertain?: { id: string; options: SendOptions };
  private deliveryObserved = false;

  get empty(): boolean {
    return !this.text.trim() && !this.attachments.length;
  }

  get deliveryUncertain(): boolean {
    return !!this.uncertain;
  }

  get canMoveToReplacement(): boolean {
    return !this.sending && !this.deliveryObserved;
  }

  edit(text: string) {
    if (this.text === text) return;
    this.text = text;
    this.revision++;
    this.uncertain = undefined;
  }

  addAttachments(
    files: PhoneAttachment[],
    t: PhoneTranslate = (key, args) => phoneTranslate("zh", key, args),
  ): void {
    if (!files.length) return;
    const all = [...this.attachments, ...files];
    if (
      this.sending ||
      this.deliveryUncertain ||
      all.length > MOBILE_MAX_ATTACHMENTS ||
      all.reduce((bytes, attachment) => bytes + attachment.file.size, 0) >
        MOBILE_MAX_ATTACHMENT_TOTAL_BYTES
    ) {
      for (const attachment of files) attachment.dispose?.();
      throw new Error(t("attachmentLimit"));
    }
    this.attachments = all;
    this.revision++;
  }

  removeAttachment(id: string): void {
    if (this.sending || this.deliveryUncertain) return;
    const found = this.attachments.find((attachment) => attachment.clientId === id);
    if (!found) return;
    this.attachments = this.attachments.filter((attachment) => attachment !== found);
    found.dispose?.();
    this.revision++;
  }

  dispose(): void {
    this.sentPreviews.clear();
    this.clearAttachments();
  }

  private clearAttachments(): void {
    const files = this.attachments;
    this.attachments = [];
    for (const attachment of files) attachment.dispose?.();
  }

  /** A confirmed history repair preserves the draft for a new manual send. */
  retireDeliveryIdentity(): void {
    this.uncertain = undefined;
    this.revision++;
  }

  private clearDelivered(): void {
    this.clearAttachments();
    this.edit("");
    this.uncertain = undefined;
  }

  reconcile(
    app: Pick<RemoteApp, "turnQueue" | "chat" | "activeSessionId" | "activeRoomId">,
    id: string,
    kind: "session" | "room" = "session",
  ): boolean {
    const messageId = this.uncertain?.id;
    const selectedId = kind === "room" ? app.activeRoomId : app.activeSessionId;
    if (!messageId || selectedId !== id) return false;
    const target = app.turnQueue?.target;
    const targetId = target?.kind === "room" ? target.roomId : target?.sessionId;
    const listed =
      target?.kind === kind &&
      targetId === id &&
      app.turnQueue!.entries.some(
        (entry) =>
          entry.ownDevice && entry.clientMessageId === messageId && entry.status !== "uncertain",
      );
    const delivered = app.chat.items.some(
      (item) => item.kind === "user" && item.clientMessageId === messageId,
    );
    if (!listed && !delivered) return false;
    this.clearDelivered();
    return true;
  }

  async send(
    sendChat: RemoteApp["sendChat"],
    sessionId: string | undefined,
    refresh: () => void,
    permissionMode?: RemoteApp["permissionMode"],
    kind: "session" | "room" = "session",
    expectedDraftKey?: string,
  ) {
    const text = this.text.trim();
    if ((!text && !this.attachments.length) || this.sending) return;
    const revision = this.revision;
    // A retry keeps the original model so the Host can match its receipt, but
    // uses the permission mode shown now: the Host saves the mode it receives,
    // and the Desktop may have tightened it while the receipt was lost.
    const { permissionMode: _original, ...model } = this.uncertain?.options ?? {
      ...(this.model?.kind === "native" ? { nativeConnectionId: this.model.id } : {}),
      ...(this.model?.kind === "external" ? { modelKey: this.model.id } : {}),
    };
    const options: SendOptions = {
      ...model,
      ...(permissionMode ? { permissionMode } : {}),
    };
    const hasPreview = kind === "session" && this.attachments.some((item) => item.previewUri);
    const clientMessageId =
      this.uncertain?.id ??
      (hasPreview
        ? (globalThis.crypto?.randomUUID?.() ??
          "mobile-image-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2))
        : undefined);
    if (clientMessageId && hasPreview) {
      this.sentPreviews.set(
        clientMessageId,
        this.attachments.map((item) => ({
          name: item.file.name,
          uri: item.previewUri,
          fullImage: item.fullImage,
          size: item.fullImage ? item.file.size : 0,
        })),
      );
      let retained = 0;
      let messages = 0;
      for (const [id, entries] of [...this.sentPreviews].reverse()) {
        messages++;
        retained += entries.reduce((sum, entry) => sum + entry.size, 0);
        if (
          (retained > MOBILE_MAX_ATTACHMENT_TOTAL_BYTES || messages > 8) &&
          id !== clientMessageId
        )
          this.sentPreviews.delete(id);
      }
    }
    this.sending = true;
    refresh();
    try {
      const ok = await sendChat({
        text,
        ...(kind === "room" ? { expectedRoomId: sessionId } : { expectedSessionId: sessionId }),
        ...(expectedDraftKey !== undefined ? { expectedDraftKey } : {}),
        attachments: this.attachments,
        clientMessageId,
        ...options,
        onUncertain: (id) => {
          this.deliveryObserved = true;
          if (revision === this.revision) this.uncertain = { id, options };
        },
        onRetired: () => {
          if (revision === this.revision) this.uncertain = undefined;
        },
      });
      if (ok) this.deliveryObserved = true;
      if (ok && revision === this.revision) this.clearDelivered();
      else if (ok) {
        // Images cannot change while sending, so they were part of this message;
        // only text edited in flight is a new draft.
        this.clearAttachments();
        this.uncertain = undefined;
        this.revision++;
      }
    } finally {
      this.sending = false;
      refresh();
    }
  }
}

export function moveUnusedWorkDraft(
  drafts: Map<string, MobileMessageDraft>,
  from: string,
  to: string,
) {
  const draft = drafts.get(from);
  if (!draft?.canMoveToReplacement || drafts.has(to)) return;
  drafts.delete(from);
  drafts.set(to, draft);
}
