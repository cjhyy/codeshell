import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import type { PickedImage } from "./image-attachments";

/** Owned by one conversation for as long as the phone stays connected to this Host. */
export class MobileMessageDraft {
  text = "";
  images: PickedImage[] = [];
  sending = false;
  private revision = 0;
  private uncertainId?: string;

  edit(text: string) {
    if (this.text === text) return;
    this.text = text;
    this.revision++;
    this.uncertainId = undefined;
  }

  setImages(images: PickedImage[]) {
    this.images = images;
    this.revision++;
    this.uncertainId = undefined;
  }

  get empty() {
    return !this.text.trim() && this.images.length === 0;
  }

  reconcile(
    app: Pick<RemoteApp, "turnQueue" | "chat" | "activeSessionId">,
    sessionId: string,
  ): boolean {
    const id = this.uncertainId;
    if (!id || app.activeSessionId !== sessionId) return false;
    const target = app.turnQueue?.target;
    const listed =
      target?.kind === "session" &&
      target.sessionId === sessionId &&
      app.turnQueue!.entries.some(
        (entry) => entry.ownDevice && entry.clientMessageId === id && entry.status !== "uncertain",
      );
    const delivered = app.chat.items.some(
      (item) => item.kind === "user" && item.clientMessageId === id,
    );
    if (!listed && !delivered) return false;
    this.edit("");
    this.images = [];
    return true;
  }

  async send(
    sendChat: RemoteApp["sendChat"],
    sessionId: string,
    refresh: () => void,
    route: Pick<
      Parameters<RemoteApp["sendChat"]>[0],
      "modelKey" | "nativeConnectionId" | "permissionMode"
    > = {},
  ) {
    const text = this.text.trim();
    if (this.empty || this.sending) return;
    const revision = this.revision;
    this.sending = true;
    refresh();
    try {
      const ok = await sendChat({
        ...route,
        text,
        expectedSessionId: sessionId,
        attachments: this.images.map(({ clientId, file }) => ({ clientId, file })),
        clientMessageId: this.uncertainId,
        onUncertain: (id) => {
          if (revision === this.revision) this.uncertainId = id;
        },
        onRetired: () => {
          if (revision === this.revision) this.uncertainId = undefined;
        },
      });
      if (ok && revision === this.revision) {
        this.edit("");
        this.images = [];
      }
    } finally {
      this.sending = false;
      refresh();
    }
  }
}
