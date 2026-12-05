import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";

/** Owned by one conversation for as long as the phone stays connected to this Host. */
export class MobileMessageDraft {
  text = "";
  sending = false;
  private revision = 0;
  private uncertainId?: string;

  edit(text: string) {
    if (this.text === text) return;
    this.text = text;
    this.revision++;
    this.uncertainId = undefined;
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
    return true;
  }

  async send(sendChat: RemoteApp["sendChat"], sessionId: string, refresh: () => void) {
    const text = this.text.trim();
    if (!text || this.sending) return;
    const revision = this.revision;
    this.sending = true;
    refresh();
    try {
      const ok = await sendChat({
        text,
        expectedSessionId: sessionId,
        attachments: [],
        clientMessageId: this.uncertainId,
        onUncertain: (id) => {
          if (revision === this.revision) this.uncertainId = id;
        },
        onRetired: () => {
          if (revision === this.revision) this.uncertainId = undefined;
        },
      });
      if (ok && revision === this.revision) this.edit("");
    } finally {
      this.sending = false;
      refresh();
    }
  }
}
