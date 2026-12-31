import { phoneTranslate, type PhoneTranslate } from "./phone-messages";
import {
  MOBILE_MAX_ATTACHMENTS,
  MOBILE_MAX_ATTACHMENT_TOTAL_BYTES,
  type MobileComposerAttachment,
} from "@codeshell/web/lib/mobileAttachments";
import { newRequestId } from "@codeshell/web/lib/platform";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";

type UploadPaused = NonNullable<Parameters<RemoteApp["sendChat"]>[0]["onUploadPaused"]>;
/** The computer deletes a part after this silence. The message then starts again from zero. */
const PART_LIFETIME_MS = 30 * 60 * 1000;

type SendOptions = Pick<
  Parameters<RemoteApp["sendChat"]>[0],
  | "goalInput"
  | "turnModel"
  | "command"
  | "modelKey"
  | "nativeConnectionId"
  | "expectedModel"
  | "permissionMode"
>;

export interface PhoneAttachment extends MobileComposerAttachment {
  previewUri?: string;
  fullImage?: () => Promise<string>;
  dispose?(): void;
}

export type PhoneModelChoice =
  | ({ kind: "turn"; label: string } & NonNullable<SendOptions["turnModel"]>)
  | {
      /** Changes the Session's own model. A `turn` choice is for one message only. */
      kind: "native" | "external";
      id: string;
      label: string;
      /** The Session's model when this was picked; `null` when it had none. */
      base?: string | null;
    };

/** Whole megabytes, as shown to people. */
export const megabytes = (bytes: number) => Math.floor(bytes / 1024 / 1024);

/** What one message carries besides its text, files and the permission shown when it is sent. */
type Intent = Omit<SendOptions, "permissionMode">;

/** A message that left the composer. Its content stays here until the Host answers. */
type Submitted = Pick<
  MobileMessageDraft,
  "text" | "attachments" | "lostFiles" | "goalInput" | "command" | "model"
> & {
  id: string;
  /** What it was sent with. Only the same message may use its key again. */
  intent: Intent;
  unknown: boolean;
  /**
   * The Host did not take it, and the composer had other content. It waits
   * beside the composer until the person puts it back or drops it. A missing
   * one keeps its key for a manual resend; a rejected one gets a new key. An
   * unproven one was sent to a room before the app restarted: no read can
   * settle it any more, so it says so and also keeps its key.
   */
  unsent?: "rejected" | "missing" | "unproven";
};

/**
 * One message as it outlives the app. Files are only counted: their bytes stay
 * with the running app, and the person chooses them again.
 */
export type SavedMessage = Partial<Pick<Submitted, "goalInput" | "command" | "model">> & {
  /** `draft` was in the composer, `sent` left it without a final answer. */
  state: "draft" | "sent" | NonNullable<Submitted["unsent"]>;
  /** Its key. A draft has one only when a resend must use it again. */
  id?: string;
  /** Which CLI thread may reuse this delivery key, independent of the draft's location. */
  roomThread?: string;
  text: string;
  files?: number;
};

const savedContent = (
  message: Pick<
    Submitted,
    "text" | "attachments" | "lostFiles" | "goalInput" | "command" | "model"
  >,
) => {
  const files = message.attachments.length + message.lostFiles;
  return {
    text: message.text,
    ...(files && { files }),
    ...(message.goalInput && { goalInput: message.goalInput }),
    ...(message.command && { command: message.command }),
    ...(message.model?.kind === "turn" && { model: message.model }),
  };
};

const messageIntent = ({
  model,
  goalInput,
  command,
}: Pick<Partial<Submitted>, "model" | "goalInput" | "command">): Intent => ({
  ...(model?.kind === "turn" && {
    turnModel: { id: model.id, effort: model.effort, revision: model.revision },
  }),
  ...(goalInput && { goalInput }),
  ...(command && { command }),
  ...(model?.kind === "native" ? { nativeConnectionId: model.id } : {}),
  ...(model?.kind === "external" ? { modelKey: model.id } : {}),
  ...(model && model.kind !== "turn" && model.base !== undefined
    ? { expectedModel: model.base }
    : {}),
});

export function roomDraftKey(app: Pick<RemoteApp, "roomDraftAuthority">, roomId: string) {
  return JSON.stringify(["room", app.roomDraftAuthority, roomId]);
}

type CheckDelivery = NonNullable<RemoteApp["checkDelivery"]>;

/** Owned by one conversation for as long as the phone stays connected to this Host. */
export class MobileMessageDraft {
  storageStatus?: "saving" | "saved" | "failed";
  private roomThread?: string;

  /** A new room gets its first thread after admission. Only a different known
   * thread invalidates the previous thread's pending receipts and upload. */
  bindRoomThread(thread?: string): boolean {
    if (!thread || this.sending || this.roomThread === thread) return false;
    const replaced = this.roomThread !== undefined;
    this.roomThread = thread;
    if (replaced) {
      this.uncertain?.forget?.();
      this.leaveSession();
    }
    return replaced;
  }

  /** `home` is the key of the new conversation this was started for. */
  constructor(readonly home?: string) {}
  text = "";
  sending = false;
  /** Files of the message being sent that still travel to the computer. */
  upload?: Parameters<NonNullable<Parameters<RemoteApp["sendChat"]>[0]["onUploadProgress"]>>[0];
  private uploading?: AbortController;
  /** These files arrived in part or whole under this key. Nothing was submitted under it. */
  private paused?: {
    id: string;
    text: string;
    intent: Intent;
    attachments: PhoneAttachment[];
    part?: Parameters<UploadPaused>[1];
  };
  attachments: PhoneAttachment[] = [];
  /** Files an app restart took from this message. It is not sent until they are settled. */
  lostFiles = 0;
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
  /** `checked`: a read of its receipt gave no answer. `forget` ends the wait for one. */
  private uncertain?: { id: string; intent: Intent; checked?: boolean; forget?: () => void };
  private deliveryObserved = false;
  /** The composer holds a message the Host has no record of, to resend under its key. */
  private retry?: { id: string; intent: Intent };
  /** Messages being looked up, with the newest request made while the read was out. */
  private readonly checking = new Map<string, CheckDelivery | undefined>();
  private flight?: {
    id: string;
    intent: Intent;
    revision: number;
    text: string;
    shown?: Submitted;
  };
  private submitted: Submitted[] = [];
  /**
   * Keys that will not be used again: the Host refused the message, or never
   * recorded it and the person replaced it instead of resending.
   */
  private readonly abandoned = new Set<string>();

  private abandonRetry(): void {
    if (this.retry) {
      this.abandoned.add(this.retry.id);
      if (this.paused?.id === this.retry.id) this.releasePaused();
    }
    this.retry = undefined;
  }

  /** An upload is moving right now, not waiting for a connection. */
  get uploadMoving(): boolean {
    return !!this.upload && !this.upload.waiting;
  }

  /** Set while sending the composer's message would continue an upload. */
  get pausedUpload(): { sent: number; total: number } | undefined {
    if (this.sending || this.uncertain || !this.continuesPaused()) return;
    const { part } = this.paused!;
    return part?.at && Date.now() - part.at < PART_LIFETIME_MS ? part : undefined;
  }

  private continuesPaused(): boolean {
    const { paused } = this;
    return (
      paused?.attachments === this.attachments &&
      paused.text === this.text.trim() &&
      JSON.stringify(paused.intent) === JSON.stringify(messageIntent(this))
    );
  }

  /** The part will not be continued, so it does not take up the computer until it expires. */
  private releasePaused(): void {
    const { paused } = this;
    if (!paused) return;
    const { id } = paused;
    this.paused = undefined;
    // A resend and a message on its way still use their key.
    if (![this.retry, this.flight, ...this.submitted].some((message) => message?.id === id))
      this.abandoned.add(id);
    paused.part?.release();
  }

  /** Whether this message is in or beside the composer, so nothing else should show it. */
  holds(id: string): boolean {
    if (this.abandoned.has(id)) return true;
    const submitted = this.submitted.find((message) => message.id === id);
    if (submitted) return !!submitted.unsent;
    return (
      this.uncertain?.id === id ||
      this.retry?.id === id ||
      this.paused?.id === id ||
      (this.sending && this.flight?.id === id)
    );
  }

  /** The composer's own content cannot change: it is being sent or its delivery is unproven. */
  get locked(): boolean {
    return (this.sending && !this.flight?.shown) || this.deliveryUncertain;
  }

  /** Messages in the transcript whose delivery only a read of the original receipt can settle. */
  get awaiting(): readonly Submitted[] {
    return this.submitted.filter((message) => message.unknown && !message.unsent);
  }

  /**
   * The transcript shows these inputs now. Move the matching message out of the
   * composer: one message is on screen once, and the next one can be written.
   */
  project(shown: ReadonlySet<string>): boolean {
    const flight = this.sending ? this.flight : undefined;
    const original = flight ?? this.uncertain;
    const id = original?.id;
    if (!id || flight?.shown || !shown.has(id)) return false;
    // Text edited while the message left is already the next draft.
    const edited = !!flight && flight.revision !== this.revision;
    const message: Submitted = {
      id,
      intent: original.intent,
      unknown: !!this.uncertain,
      text: flight?.text ?? this.text,
      attachments: this.attachments,
      lostFiles: this.lostFiles,
      goalInput: this.goalInput,
      command: this.command,
      model: this.model?.kind === "turn" ? this.model : undefined,
    };
    this.submitted.push(message);
    if (flight) flight.shown = message;
    this.attachments = [];
    this.lostFiles = 0;
    this.goalInput = undefined;
    this.command = undefined;
    if (message.model) this.model = undefined;
    if (!edited) this.text = "";
    this.uncertain = undefined;
    this.retry = undefined;
    this.revision++;
    return true;
  }

  /** Messages the Host did not take, waiting beside the composer. */
  get unsent(): readonly Pick<Submitted, "id" | "text" | "attachments" | "lostFiles" | "unsent">[] {
    return this.submitted.filter((message) => message.unsent);
  }

  /** Apply the Host's one answer about a message that already left the composer. */
  private settle(message: Submitted, answer: "accepted" | "rejected" | "missing"): void {
    if (answer === "accepted") {
      const { modelKey, nativeConnectionId } = message.intent;
      const picked = this.model && this.model.kind !== "turn" ? this.model.id : undefined;
      if (picked && picked === (modelKey ?? nativeConnectionId)) this.model = undefined;
      return this.forget(message);
    }
    message.unsent = answer;
    this.putBack(message.id);
  }

  /** It goes back only where it cannot meet another message's content or resend key. */
  private putBack(id: string): void {
    if (
      this.empty &&
      !this.locked &&
      !this.retry &&
      !this.goalInput &&
      !this.command &&
      this.model?.kind !== "turn"
    )
      this.restore(id);
  }

  /** Everything here that is still unsent or unconfirmed, for a later start of the app. */
  save(): SavedMessage[] {
    const flight = this.sending ? this.flight : undefined;
    const left = flight?.shown ? undefined : (flight ?? this.uncertain);
    const saved: SavedMessage[] = this.submitted.map((message) => ({
      ...savedContent(message),
      state: message.unsent ?? "sent",
      id: message.id,
    }));
    if (left)
      saved.push({
        ...savedContent(this),
        text: flight?.text ?? this.text,
        state: "sent",
        id: left.id,
      });
    if (!left && !this.empty)
      saved.unshift({
        ...savedContent(this),
        state: "draft",
        ...(this.retry && { id: this.retry.id }),
      });
    // Text edited while the message leaves is already the next draft.
    else if (left && flight && flight.revision !== this.revision && this.text.trim())
      saved.unshift({ text: this.text, state: "draft" });
    if (this.roomThread)
      for (const message of saved) if (message.id) message.roomThread = this.roomThread;
    return saved;
  }

  /**
   * Take in what an earlier start of the app saved. Nothing is sent: an
   * unconfirmed message is only looked up under its key, and a draft never
   * replaces what is in the composer now.
   */
  load(saved: readonly SavedMessage[], kind: "session" | "room"): void {
    for (const { state, id: key, roomThread, text, files = 0, ...content } of saved) {
      if (kind === "room" && roomThread) this.roomThread ??= roomThread;
      const replaced = kind === "room" && roomThread && roomThread !== this.roomThread;
      const id = !key || replaced ? newRequestId() : key;
      if (this.holds(id) || this.submitted.some((message) => message.id === id)) continue;
      const sent = state === "sent";
      const unconfirmed = kind === "room" ? "unproven" : undefined;
      const draft = key && !replaced ? "missing" : "rejected";
      this.submitted.push({
        ...content,
        id,
        intent: messageIntent(content),
        text,
        attachments: [],
        lostFiles: files,
        unknown: sent && kind === "session",
        unsent: sent ? unconfirmed : state === "draft" ? draft : state,
      });
      if (sent) this.deliveryObserved = true;
      if (state === "draft") this.putBack(id);
    }
  }

  private forget(message: Submitted): void {
    this.submitted = this.submitted.filter((entry) => entry !== message);
    for (const attachment of message.attachments) attachment.dispose?.();
  }

  /** The composer's content as a message waiting beside it. */
  private waiting(): Submitted[] {
    if (this.empty) return [];
    return [
      {
        id: this.retry?.id ?? newRequestId(),
        intent: this.retry?.intent ?? {},
        unknown: false,
        unsent: this.retry ? "missing" : "rejected",
        text: this.text,
        attachments: this.attachments,
        lostFiles: this.lostFiles,
        goalInput: this.goalInput,
        command: this.command,
        model: this.model?.kind === "turn" ? this.model : undefined,
      },
    ];
  }

  /** Text written elsewhere continues here. What was waiting here stays beside it. */
  carry(text: string): void {
    if (!text.trim()) return;
    if (!this.locked && !this.empty) {
      this.submitted.push(...this.waiting());
      this.attachments = [];
      this.lostFiles = 0;
      this.goalInput = undefined;
      this.command = undefined;
      this.retry = undefined;
    }
    this.edit(text);
  }

  /** Put an unsent message into the composer. What was being written takes its place. */
  restore(id: string): void {
    const message = this.submitted.find((entry) => entry.unsent && entry.id === id);
    if (!message || this.locked) return;
    const turnModel = this.model?.kind === "turn" ? this.model : undefined;
    const current = this.waiting();
    this.submitted = this.submitted.flatMap((entry) => (entry === message ? current : [entry]));
    this.text = message.text;
    this.attachments = message.attachments;
    this.lostFiles = message.lostFiles;
    this.goalInput = message.goalInput;
    this.command = message.command;
    if (message.model || turnModel) this.model = message.model;
    this.retry =
      message.unsent === "rejected" ? undefined : { id: message.id, intent: message.intent };
    this.revision++;
  }

  /** The person gives an unsent message up. */
  discard(id: string): void {
    const message = this.submitted.find((entry) => entry.unsent && entry.id === id);
    if (!message) return;
    if (message.unsent !== "rejected") this.abandoned.add(id);
    if (this.paused?.attachments === message.attachments) this.releasePaused();
    this.forget(message);
  }

  /**
   * One read per message at a time. A request made meanwhile reads once more
   * when the first answers nothing: that read can belong to a connection or a
   * selection the reader has left since.
   */
  private async read(check: CheckDelivery, kind: "room" | "session", id: string, message: string) {
    if (this.checking.has(message)) {
      this.checking.set(message, check);
      return "unknown";
    }
    try {
      for (let next: CheckDelivery | undefined = check; next; next = this.checking.get(message)) {
        this.checking.set(message, undefined);
        const status = await next(kind, id, message);
        if (status !== "unknown") return status;
      }
      return "unknown";
    } finally {
      this.checking.delete(message);
    }
  }

  /** Called on terminal output or reconnect. The transcript only triggers the read. */
  async verify(
    check: RemoteApp["checkDelivery"],
    kind: "room" | "session",
    id: string,
    refresh: () => void,
  ) {
    for (const message of check ? this.submitted.filter((entry) => entry.unknown) : []) {
      if (message.unsent || this.flight?.shown === message) continue;
      const status = await this.read(check!, kind, id, message.id);
      if (status === "unknown" || !this.submitted.includes(message) || message.unsent) continue;
      this.settle(message, status);
      refresh();
    }
    const original = this.uncertain;
    if (!check || !original || this.sending) return;
    const status = await this.read(check, kind, id, original.id);
    if (status === "unknown") {
      if (original.checked || this.checking.has(original.id)) return;
      original.checked = true;
      return refresh();
    }
    if (this.uncertain !== original) {
      // Its transcript row appeared during the read and took it out of the composer.
      const shown = this.awaiting.find((message) => message.id === original.id);
      if (!shown) return;
      this.settle(shown, status);
      refresh();
      return;
    }
    if (status === "accepted") this.clearDelivered();
    else {
      this.uncertain = undefined;
      // Keep the idempotence key even if a delayed reservation races a negative lookup.
      if (status === "missing") this.retry = original;
    }
    refresh();
  }

  get empty(): boolean {
    return !this.text.trim() && !this.attachments.length && !this.lostFiles;
  }

  get deliveryUncertain(): boolean {
    return !!this.uncertain;
  }

  /** The composer's message was checked without an answer, and the wait for one can end. */
  get undecided(): boolean {
    return !this.sending && !!this.uncertain?.checked && !!this.uncertain.forget;
  }

  /** The person ends that wait. The first message can still have arrived. */
  keepAsDraft(): void {
    if (!this.undecided) return;
    this.uncertain!.forget!();
    this.retireDeliveryIdentity();
  }

  /** Nothing here can have reached the Host, so it belongs to no Session yet. */
  get unused(): boolean {
    return (
      !this.sending && !this.deliveryObserved && this.submitted.every((message) => message.unsent)
    );
  }

  /** It follows when its Session is replaced. The reply to a message being sent must find it here. */
  get canMoveToReplacement(): boolean {
    return !this.sending;
  }

  /**
   * Its Session was replaced: a message without an answer is a draft again. Nothing
   * keeps a key, an uploaded part or a choice that was made for that Session.
   */
  leaveSession(): void {
    this.cancelUpload();
    this.retireDeliveryIdentity();
    this.deliveryObserved = false;
    this.command = undefined;
    this.goalInput = undefined;
    if (this.model?.kind === "turn") this.model = undefined;
    else if (this.model) this.model = { ...this.model, base: undefined };
    for (const message of [...this.submitted]) {
      message.command = message.goalInput = message.model = undefined;
      this.settle(message, "rejected");
    }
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
    maxBytes = MOBILE_MAX_ATTACHMENT_TOTAL_BYTES,
  ): void {
    if (!files.length) return;
    const all = [...this.attachments, ...files];
    if (
      this.locked ||
      all.length > MOBILE_MAX_ATTACHMENTS ||
      all.reduce((bytes, attachment) => bytes + attachment.file.size, 0) > maxBytes
    ) {
      for (const attachment of files) attachment.dispose?.();
      throw new Error(t("attachmentLimit", { size: megabytes(maxBytes) }));
    }
    this.abandonRetry();
    if (this.paused?.attachments === this.attachments) this.releasePaused();
    this.attachments = all;
    this.lostFiles = Math.max(0, this.lostFiles - files.length);
    this.revision++;
  }

  /**
   * The person stops an upload, also a paused one. The message was not
   * submitted yet and stays in the composer, and the computer deletes its part.
   */
  cancelUpload(): void {
    this.uploading?.abort();
    this.releasePaused();
  }

  /** The person sends the message without the files a restart took. */
  dropLostFiles(): void {
    if (this.locked || !this.lostFiles) return;
    this.lostFiles = 0;
    this.abandonRetry();
    this.revision++;
  }

  removeAttachment(id: string): void {
    if (this.locked) return;
    const found = this.attachments.find((attachment) => attachment.clientId === id);
    if (!found) return;
    if (this.paused?.attachments === this.attachments) this.releasePaused();
    this.attachments = this.attachments.filter((attachment) => attachment !== found);
    this.abandonRetry();
    found.dispose?.();
    this.revision++;
  }

  dispose(): void {
    this.cancelUpload();
    this.sentPreviews.clear();
    this.clearAttachments();
    for (const { attachments } of this.submitted)
      for (const attachment of attachments) attachment.dispose?.();
    this.submitted = [];
  }

  /** An entrance with its own admission receipt (Mimi) can release the
   * picked files while keeping the same bounded preview cache as a work chat. */
  acceptAttachments(clientMessageId: string): void {
    this.rememberPreviews(clientMessageId);
    this.clearAttachments();
  }

  private rememberPreviews(clientMessageId: string): void {
    if (this.attachments.some((item) => item.previewUri)) {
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
  }

  private clearAttachments(): void {
    const files = this.attachments;
    this.attachments = [];
    for (const attachment of files) attachment.dispose?.();
  }

  /** The composer keeps its content for a new manual send, under a new key. */
  retireDeliveryIdentity(): void {
    if (this.retry && this.paused?.id === this.retry.id) this.releasePaused();
    this.uncertain = undefined;
    this.retry = undefined;
    this.revision++;
  }

  private clearDelivered(): void {
    this.clearAttachments();
    this.lostFiles = 0;
    this.retry = undefined;
    this.command = undefined;
    this.goalInput = undefined;
    // An accepted message made the choice the Session's own; its row shows it from here on.
    this.model = undefined;
    this.edit("");
    this.uncertain = undefined;
  }

  reconcile(
    app: Pick<
      RemoteApp,
      "turnQueue" | "moveQueuedTurn" | "chat" | "activeSessionId" | "activeRoomId"
    >,
    id: string,
    kind: "session" | "room" = "session",
  ): boolean {
    // A queued message left the composer even when its enqueue reply was lost
    // and no input receipt exists yet.
    const messageId = this.sending ? undefined : (this.uncertain?.id ?? this.retry?.id);
    const selectedId = kind === "room" ? app.activeRoomId : app.activeSessionId;
    const open = this.submitted.filter(({ unsent, unknown }) =>
      unsent ? unsent !== "rejected" : unknown,
    );
    if ((!messageId && !open.length) || selectedId !== id) return false;
    const target = app.turnQueue?.target;
    const targetId = target?.kind === "room" ? target.roomId : target?.sessionId;
    if (target?.kind !== kind || targetId !== id) return false;
    // Only the shared Session queue exposes moveQueuedTurn. It has already
    // stored the payload when it reports an unconfirmed claim. Legacy queues
    // and rooms still need the original draft until admission is confirmed.
    const shared = kind === "session" && !!app.moveQueuedTurn;
    const listed = new Set(
      app.turnQueue!.entries.flatMap((entry) =>
        entry.ownDevice && (shared || entry.status !== "uncertain") ? [entry.clientMessageId] : [],
      ),
    );
    const queued = open.filter((message) => listed.has(message.id));
    for (const message of queued) this.forget(message);
    if (!messageId || !listed.has(messageId)) return queued.length > 0;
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
    if (this.lostFiles && !this.uncertain) return;
    const revision = this.revision;
    // A retry keeps the original model so the Host can match its receipt, but
    // uses the permission mode shown now: the Host saves the mode it receives,
    // and the Desktop may have tightened it while the receipt was lost.
    const intent: Intent = this.uncertain?.intent ?? messageIntent(this);
    const options: SendOptions = {
      ...intent,
      ...(permissionMode ? { permissionMode } : {}),
    };
    // With another model, command or Goal it is another message, not a resend.
    if (this.retry && JSON.stringify(this.retry.intent) !== JSON.stringify(intent))
      this.abandonRetry();
    const resend = !this.uncertain && !!this.retry;
    // A message is named before it leaves, so its transcript copy can be
    // recognized and a restarted app still knows that it left.
    const { attachments } = this;
    // Changed content is another message, unless the paused one waits beside the composer.
    if (
      !this.continuesPaused() &&
      !this.submitted.some((message) => message.attachments === this.paused?.attachments)
    )
      this.releasePaused();
    const clientMessageId =
      this.uncertain?.id ??
      this.retry?.id ??
      (this.continuesPaused() ? this.paused!.id : newRequestId());
    if (kind === "session") this.rememberPreviews(clientMessageId);
    this.sending = true;
    const flight: NonNullable<MobileMessageDraft["flight"]> = {
      id: clientMessageId,
      intent,
      revision,
      text: this.text,
    };
    this.flight = flight;
    const uploading = (this.uploading = new AbortController());
    // Only an explicit answer changes what was known: a check stays unconfirmed,
    // and a resend that never left keeps the key of the missing original.
    const original = this.uncertain;
    let answer: "accepted" | "unknown" | "missing" | "rejected" = original
      ? "unknown"
      : resend
        ? "missing"
        : "rejected";
    refresh();
    try {
      const persist = (refresh as { persist?: (draft: MobileMessageDraft) => Promise<boolean> })
        .persist;
      if (!original && persist) {
        const saved = await persist(this);
        if (!saved || uploading.signal.aborted || revision !== this.revision) {
          if (!saved) this.storageStatus = "failed";
          return;
        }
      }
      const ok = await sendChat({
        text,
        ...(kind === "room" ? { expectedRoomId: sessionId } : { expectedSessionId: sessionId }),
        ...(expectedDraftKey !== undefined ? { expectedDraftKey } : {}),
        attachments,
        clientMessageId,
        ...options,
        ...(this.uncertain && { checkOnly: true }),
        ...(resend && { resend: true }),
        cancelUpload: uploading.signal,
        onUploadProgress: (progress) => {
          if (this.uploading !== uploading) return;
          // Once the computer answered, this attempt decides what remains.
          if (!progress.waiting && this.paused?.id === clientMessageId) this.paused = undefined;
          this.upload = progress.waiting || progress.sent < progress.total ? progress : undefined;
          refresh();
        },
        onUploadPaused: (id, part) => {
          if (uploading.signal.aborted) return part?.release();
          const earlier = this.paused?.id === id ? this.paused : undefined;
          if (!earlier) this.releasePaused();
          const known = earlier?.part;
          // An attempt without an answer leaves the earlier part as it was. The
          // computer may hold it under the tickets of either one.
          const kept =
            part && known && !part.at
              ? { ...known, release: () => [known, part].forEach((held) => held.release()) }
              : (part ?? known);
          this.paused = { id, text, intent, attachments, part: kept };
        },
        onLateReceipt: (id, accepted) => {
          if (this.revision !== revision || this.uncertain?.id !== id) return;
          if (accepted) this.clearDelivered();
          else {
            this.retry = { id, intent };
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
          this.retry = { id, intent };
          this.uncertain = undefined;
        },
        onUncertain: (id, forget) => {
          this.deliveryObserved = true;
          answer = "unknown";
          if (flight.shown) return;
          if (revision === this.revision) this.uncertain = { id, intent, forget };
          else forget?.();
        },
        onRetired: () => {
          answer = "rejected";
          if (this.paused?.id === clientMessageId) this.paused = undefined;
          if (!flight.shown && revision === this.revision) {
            this.uncertain = undefined;
            this.retry = undefined;
          }
        },
      });
      // This was a check. Unless it settled the message, there is no answer.
      if (original) original.checked = true;
      if (ok) {
        answer = "accepted";
        this.deliveryObserved = true;
      }
      if (flight.shown) return;
      if (ok) {
        this.model = undefined;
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
      // A new draft already occupies the composer. Transfer this input to
      // the same pending list used when its transcript row appears first.
      if (!flight.shown && answer !== "accepted" && revision !== this.revision)
        this.project(new Set([flight.id]));
      this.sending = false;
      this.flight = undefined;
      this.upload = undefined;
      this.uploading = undefined;
      // The Host has the message, or can have it: its files are no longer this phone's to manage.
      if (this.paused?.id === flight.id && (answer === "accepted" || answer === "unknown"))
        this.paused = undefined;
      // Its content is back in or beside the composer. The transcript's copy goes.
      if (answer === "rejected" && this.paused?.id !== flight.id) this.abandoned.add(flight.id);
      if (flight.shown) {
        flight.shown.unknown = true;
        if (answer !== "unknown") this.settle(flight.shown, answer);
      }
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
  draft.leaveSession();
  drafts.delete(from);
  drafts.set(to, draft);
}
