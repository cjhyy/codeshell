import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";

type SendOptions = Pick<
  Parameters<RemoteApp["sendChat"]>[0],
  "modelKey" | "nativeConnectionId" | "permissionMode"
>;

export type PhoneModelChoice =
  | { kind: "native"; id: string; label: string }
  | { kind: "external"; id: string; label: string };

/** Owned by one conversation for as long as the phone stays connected to this Host. */
export class MobileMessageDraft {
  text = "";
  sending = false;
  private revision = 0;
  model?: PhoneModelChoice;
  private uncertain?: { id: string; options: SendOptions };

  get deliveryUncertain(): boolean {
    return !!this.uncertain;
  }

  edit(text: string) {
    if (this.text === text) return;
    this.text = text;
    this.revision++;
    this.uncertain = undefined;
  }

  reconcile(
    app: Pick<RemoteApp, "turnQueue" | "chat" | "activeSessionId">,
    sessionId: string,
  ): boolean {
    const id = this.uncertain?.id;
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

  async send(
    sendChat: RemoteApp["sendChat"],
    sessionId: string,
    refresh: () => void,
    permissionMode?: RemoteApp["permissionMode"],
  ) {
    const text = this.text.trim();
    if (!text || this.sending) return;
    const revision = this.revision;
    const options = this.uncertain?.options ?? {
      ...(this.model?.kind === "native" ? { nativeConnectionId: this.model.id } : {}),
      ...(this.model?.kind === "external" ? { modelKey: this.model.id } : {}),
      ...(permissionMode ? { permissionMode } : {}),
    };
    this.sending = true;
    refresh();
    try {
      const ok = await sendChat({
        text,
        expectedSessionId: sessionId,
        attachments: [],
        clientMessageId: this.uncertain?.id,
        ...options,
        onUncertain: (id) => {
          if (revision === this.revision) this.uncertain = { id, options };
        },
        onRetired: () => {
          if (revision === this.revision) this.uncertain = undefined;
        },
      });
      if (ok && revision === this.revision) this.edit("");
    } finally {
      this.sending = false;
      refresh();
    }
  }
}
