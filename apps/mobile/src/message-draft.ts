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
  private revision = 0;
  model?: PhoneModelChoice;
  private uncertain?: { id: string; options: SendOptions };

  get empty(): boolean {
    return !this.text.trim() && !this.attachments.length;
  }

  get deliveryUncertain(): boolean {
    return !!this.uncertain;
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
    this.dispose();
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
    sessionId: string,
    refresh: () => void,
    permissionMode?: RemoteApp["permissionMode"],
    kind: "session" | "room" = "session",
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
    const options: SendOptions = { ...model, ...(permissionMode ? { permissionMode } : {}) };
    this.sending = true;
    refresh();
    try {
      const ok = await sendChat({
        text,
        ...(kind === "room" ? { expectedRoomId: sessionId } : { expectedSessionId: sessionId }),
        attachments: this.attachments,
        clientMessageId: this.uncertain?.id,
        ...options,
        onUncertain: (id) => {
          if (revision === this.revision) this.uncertain = { id, options };
        },
        onRetired: () => {
          if (revision === this.revision) this.uncertain = undefined;
        },
      });
      if (ok && revision === this.revision) this.clearDelivered();
      else if (ok) {
        // Images cannot change while sending, so they were part of this message;
        // only text edited in flight is a new draft.
        this.dispose();
        this.uncertain = undefined;
        this.revision++;
      }
    } finally {
      this.sending = false;
      refresh();
    }
  }
}
