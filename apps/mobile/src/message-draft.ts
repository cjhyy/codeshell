import { phoneTranslate, type PhoneTranslate } from "./phone-messages";
import {
  MOBILE_MAX_ATTACHMENTS,
  MOBILE_MAX_ATTACHMENT_TOTAL_BYTES,
  type MobileComposerAttachment,
} from "@codeshell/web/lib/mobileAttachments";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";

type SendOptions = Pick<
  Parameters<RemoteApp["sendChat"]>[0],
  "goalInput" | "turnModel" | "command" | "modelKey" | "nativeConnectionId" | "permissionMode"
>;

export interface PhoneAttachment extends MobileComposerAttachment {
  previewUri?: string;
  fullImage?: () => Promise<string>;
  dispose?(): void;
}

export type PhoneModelChoice =
  | ({ kind: "turn"; label: string } & NonNullable<SendOptions["turnModel"]>)
  | { kind: "native"; id: string; label: string }
  | { kind: "external"; id: string; label: string };

/** A message the transcript already shows. Its content stays here until the Host answers. */
type Submitted = Pick<
  MobileMessageDraft,
  "text" | "attachments" | "goalInput" | "command" | "model"
> & {
  id: string;
  unknown: boolean;
  /** The composer already went on from this text, so it is not added to it again. */
  reworded: boolean;
  /** The Host answers a lookup once. Kept until the composer can take the message back. */
  answer?: "accepted" | "rejected" | "missing";
};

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
  goalInput?: SendOptions["goalInput"];
  setGoal(intent?: SendOptions["goalInput"]) {
    if (this.locked) return;
    this.goalInput = intent;
    if (intent) this.command = undefined;
    this.abandonRetry();
    this.revision++;
  }
  command?: SendOptions["command"];
  private uncertain?: { id: string; options: SendOptions };
  private deliveryObserved = false;
  private retryId?: string;
  private checking?: string;
  private flight?: { id?: string; revision: number; text: string; shown?: Submitted };
  private submitted: Submitted[] = [];
  /** Messages the Host never recorded and the person replaced instead of resending. */
  private readonly abandoned = new Set<string>();

  private abandonRetry(): void {
    if (this.retryId) this.abandoned.add(this.retryId);
    this.retryId = undefined;
  }

  /** Whether this message is still in the composer, so nothing else should show it. */
  holds(id: string): boolean {
    if (this.abandoned.has(id)) return true;
    if (this.submitted.some((message) => message.id === id)) return false;
    return (
      this.uncertain?.id === id || this.retryId === id || (this.sending && this.flight?.id === id)
    );
  }

  /** The composer's own content cannot change: it is being sent or its delivery is unproven. */
  get locked(): boolean {
    return (this.sending && !this.flight?.shown) || this.deliveryUncertain;
  }

  /** Messages in the transcript whose delivery only a read of the original receipt can settle. */
  get awaitingReceipt(): boolean {
    return this.submitted.some((message) => message.unknown && !message.answer);
  }

  /**
   * The transcript shows these inputs now. Move the matching message out of the
   * composer: one message is on screen once, and the next one can be written.
   */
  project(shown: ReadonlySet<string>): boolean {
    const flight = this.sending ? this.flight : undefined;
    const id = flight ? flight.id : this.uncertain?.id;
    if (!id || flight?.shown || !shown.has(id)) return false;
    // Text edited while the message left is already the next draft.
    const edited = !!flight && flight.revision !== this.revision;
    const message: Submitted = {
      id,
      unknown: !!this.uncertain,
      reworded: edited,
      text: flight?.text ?? this.text,
      attachments: this.attachments,
      goalInput: this.goalInput,
      command: this.command,
      model: this.model?.kind === "turn" ? this.model : undefined,
    };
    this.submitted.push(message);
    if (flight) flight.shown = message;
    this.attachments = [];
    this.goalInput = undefined;
    this.command = undefined;
    if (message.model) this.model = undefined;
    if (!edited) this.text = "";
    this.uncertain = undefined;
    this.retryId = undefined;
    this.revision++;
    return true;
  }

  /** Apply recorded answers. False if none could be applied yet. */
  private settle(): boolean {
    const ready = this.submitted.filter((message) => this.settleOne(message));
    return ready.length > 0;
  }

  private settleOne(message: Submitted): boolean {
    const status = message.answer;
    if (!status) return false;
    if (status !== "accepted") {
      // Content in flight cannot be added to. A message the Host has no record
      // of keeps its key for a manual resend, which a newer draft could not.
      if (this.locked || (status === "missing" && !this.empty)) return false;
    }
    this.submitted = this.submitted.filter((entry) => entry !== message);
    if (status === "accepted") {
      for (const attachment of message.attachments) attachment.dispose?.();
      return true;
    }
    // Give everything back; whatever was written since then follows it.
    const free = this.empty;
    if (free) this.text = message.text;
    else if (!message.reworded)
      this.text = [message.text, this.text].filter((part) => part.trim()).join("\n\n");
    this.attachments = [...message.attachments, ...this.attachments];
    if (free) {
      this.command = message.command;
      this.goalInput = message.goalInput;
    }
    this.model ??= message.model;
    this.abandonRetry();
    if (status === "missing") this.retryId = message.id;
    this.revision++;
    return true;
  }

  /** Called on terminal output or reconnect. The transcript only triggers the read. */
  async verify(
    check: RemoteApp["checkDelivery"],
    kind: "room" | "session",
    id: string,
    refresh: () => void,
  ) {
    if (this.settle()) refresh();
    for (const message of check ? this.submitted.filter((entry) => entry.unknown) : []) {
      if (message.answer || this.checking === message.id || this.flight?.shown === message)
        continue;
      this.checking = message.id;
      try {
        const status = await check!(kind, id, message.id);
        if (status === "unknown" || !this.submitted.includes(message)) continue;
        message.answer = status;
        if (this.settle()) refresh();
      } finally {
        if (this.checking === message.id) this.checking = undefined;
      }
    }
    const original = this.uncertain;
    if (!check || !original || this.sending || this.checking === original.id) return;
    this.checking = original.id;
    try {
      const status = await check(kind, id, original.id);
      if (this.uncertain !== original || status === "unknown") return;
      if (status === "accepted") this.clearDelivered();
      else {
        this.uncertain = undefined;
        // Keep the idempotence key even if a delayed reservation races a negative lookup.
        if (status === "missing") this.retryId = original.id;
      }
      refresh();
    } finally {
      if (this.checking === original.id) this.checking = undefined;
    }
  }

  get empty(): boolean {
    return !this.text.trim() && !this.attachments.length;
  }

  get deliveryUncertain(): boolean {
    return !!this.uncertain;
  }

  get canMoveToReplacement(): boolean {
    return !this.sending && !this.deliveryObserved && !this.submitted.length;
  }

  edit(text: string) {
    if (this.text === text) return;
    this.text = text;
    if (this.command && text.trim().split(/\s/, 1)[0] !== this.command.name)
      this.command = undefined;
    this.revision++;
    this.abandonRetry();
    this.uncertain = undefined;
  }

  addAttachments(
    files: PhoneAttachment[],
    t: PhoneTranslate = (key, args) => phoneTranslate("zh", key, args),
  ): void {
    if (!files.length) return;
    const all = [...this.attachments, ...files];
    if (
      this.locked ||
      all.length > MOBILE_MAX_ATTACHMENTS ||
      all.reduce((bytes, attachment) => bytes + attachment.file.size, 0) >
        MOBILE_MAX_ATTACHMENT_TOTAL_BYTES
    ) {
      for (const attachment of files) attachment.dispose?.();
      throw new Error(t("attachmentLimit"));
    }
    this.abandonRetry();
    this.attachments = all;
    this.revision++;
  }

  removeAttachment(id: string): void {
    if (this.locked) return;
    const found = this.attachments.find((attachment) => attachment.clientId === id);
    if (!found) return;
    this.attachments = this.attachments.filter((attachment) => attachment !== found);
    this.abandonRetry();
    found.dispose?.();
    this.revision++;
  }

  dispose(): void {
    this.sentPreviews.clear();
    this.clearAttachments();
    for (const { attachments } of this.submitted)
      for (const attachment of attachments) attachment.dispose?.();
    this.submitted = [];
  }

  private clearAttachments(): void {
    const files = this.attachments;
    this.attachments = [];
    for (const attachment of files) attachment.dispose?.();
  }

  /** A confirmed history repair preserves the draft for a new manual send. */
  retireDeliveryIdentity(): void {
    this.uncertain = undefined;
    this.retryId = undefined;
    this.revision++;
  }

  private clearDelivered(): void {
    this.clearAttachments();
    this.retryId = undefined;
    this.command = undefined;
    this.goalInput = undefined;
    if (this.model?.kind === "turn") this.model = undefined;
    this.edit("");
    this.uncertain = undefined;
  }

  reconcile(
    app: Pick<RemoteApp, "turnQueue" | "chat" | "activeSessionId" | "activeRoomId">,
    id: string,
    kind: "session" | "room" = "session",
  ): boolean {
    // A queued message left the composer even when its enqueue reply was lost
    // and no input receipt exists yet.
    const messageId = this.sending ? undefined : (this.uncertain?.id ?? this.retryId);
    const selectedId = kind === "room" ? app.activeRoomId : app.activeSessionId;
    if (!messageId || selectedId !== id) return false;
    const target = app.turnQueue?.target;
    const targetId = target?.kind === "room" ? target.roomId : target?.sessionId;
    const listed =
      target?.kind === kind &&
      targetId === id &&
      app.turnQueue!.entries.some(
        (entry) =>
          entry.ownDevice &&
          entry.clientMessageId === messageId &&
          (kind === "session" || entry.status !== "uncertain"),
      );
    // A partial transcript has no proof of device ownership or intent.
    if (!listed) return false;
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
      ...(this.model?.kind === "turn" && {
        turnModel: { id: this.model.id, effort: this.model.effort, revision: this.model.revision },
      }),
      ...(this.goalInput && { goalInput: this.goalInput }),
      ...(this.command && { command: this.command }),
      ...(this.model?.kind === "native" ? { nativeConnectionId: this.model.id } : {}),
      ...(this.model?.kind === "external" ? { modelKey: this.model.id } : {}),
    };
    const options: SendOptions = {
      ...model,
      ...(permissionMode ? { permissionMode } : {}),
    };
    const hasPreview = kind === "session" && this.attachments.some((item) => item.previewUri);
    const resend = !this.uncertain && !!this.retryId;
    // A Session message is named before it leaves, so its transcript copy can be recognized.
    const clientMessageId =
      this.uncertain?.id ??
      this.retryId ??
      (kind === "session"
        ? (globalThis.crypto?.randomUUID?.() ??
          "mobile-input-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2))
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
    const flight: NonNullable<MobileMessageDraft["flight"]> = {
      id: clientMessageId,
      revision,
      text: this.text,
    };
    this.flight = flight;
    // Only an explicit answer makes a delivery check anything but unconfirmed.
    let answer: "accepted" | "unknown" | "missing" | "rejected" = this.uncertain
      ? "unknown"
      : "rejected";
    refresh();
    try {
      const ok = await sendChat({
        text,
        ...(kind === "room" ? { expectedRoomId: sessionId } : { expectedSessionId: sessionId }),
        ...(expectedDraftKey !== undefined ? { expectedDraftKey } : {}),
        attachments: this.attachments,
        clientMessageId,
        ...options,
        ...(this.uncertain && { checkOnly: true }),
        ...(resend && { resend: true }),
        onLateReceipt: (id, accepted) => {
          if (this.revision !== revision || this.uncertain?.id !== id) return;
          if (accepted) this.clearDelivered();
          else {
            this.retryId = id;
            this.uncertain = undefined;
          }
          refresh();
        },
        onRetryable: (id) => {
          answer = "missing";
          if (
            flight.shown ||
            this.revision !== revision ||
            (this.uncertain && this.uncertain.id !== id)
          )
            return;
          this.retryId = id;
          this.uncertain = undefined;
        },
        onUncertain: (id) => {
          this.deliveryObserved = true;
          answer = "unknown";
          if (flight.shown) return;
          if (revision === this.revision) this.uncertain = { id, options };
        },
        onRetired: () => {
          answer = "rejected";
          if (!flight.shown && revision === this.revision) {
            this.uncertain = undefined;
            this.retryId = undefined;
          }
        },
      });
      if (ok) {
        answer = "accepted";
        this.deliveryObserved = true;
      }
      if (flight.shown) return;
      if (ok) {
        if (this.model?.kind === "turn") this.model = undefined;
        this.command = undefined;
        this.goalInput = undefined;
      }
      if (ok && revision === this.revision) this.clearDelivered();
      else if (ok) {
        // Images cannot change while sending, so they were part of this message;
        // only text edited in flight is a new draft.
        this.clearAttachments();
        this.uncertain = undefined;
        this.revision++;
      }
    } catch (error) {
      answer = "unknown";
      throw error;
    } finally {
      this.sending = false;
      this.flight = undefined;
      if (flight.shown) {
        flight.shown.unknown = true;
        if (answer !== "unknown") flight.shown.answer = answer;
      }
      this.settle();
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
  draft.command = undefined;
  draft.goalInput = undefined;
  if (draft.model?.kind === "turn") draft.model = undefined;
  drafts.delete(from);
  drafts.set(to, draft);
}
