import { sessionInputConflict, type SessionInputReceipt } from "@cjhyy/code-shell-core/session-v2";
import type {
  MobileAttachmentSummary,
  RoomPublic,
  MobileRemotePermissionMode,
} from "@cjhyy/code-shell-core";
import {
  LocalInputError,
  MobileInputNotRegistered,
  MobileInputNotSent,
  MobileModelMoved,
  type MobileSessionReads,
} from "./mobileSessionReads.js";
import {
  prepareMobileAttachments,
  type MobileComposerAttachment,
  type MobileUploadTicket,
} from "../lib/mobileAttachments.js";
import { newRequestId, remotePlatform } from "../lib/platform.js";
import { t, translate, type WebTranslationKey } from "../i18n/translate.js";
import { notifyLocal, type NoticeParams } from "./useRemoteNotice.js";
import type { RemoteApp } from "./remoteAppTypes.js";
import type { RemoteSocket } from "./useRemoteSocket.js";
import type { QueuedLocalMessages } from "./turnQueueState.js";
import type { RoomRecovery } from "./roomRecovery.js";
import type { CcRoomOpenRequest } from "./ccRoomSettingsRequests.js";
import { MobileUploadError } from "../lib/mobileChunkUpload.js";
import {
  arrivedPart,
  resumableInput,
  type ResumableInputServices,
} from "./mobileResumableUpload.js";

const UPLOAD_PROBLEMS = {
  tooLarge: "mobile.notice.uploadTooLarge",
  noSpace: "mobile.notice.uploadNoSpace",
  connection: "mobile.notice.uploadInterrupted",
  mismatch: "mobile.notice.uploadMismatch",
  cancelled: "mobile.notice.uploadCancelled",
  left: "mobile.notice.uploadLeft",
} as const satisfies Record<string, WebTranslationKey>;

/** The host explicitly refused a message, so it was not admitted. */
export class MessageRejectedError extends Error {
  constructor(
    message: string,
    readonly occupied = false,
  ) {
    super(message);
  }
}
/** A recovery invalidated delivery authority; the content must remain a manual draft. */
export class MessageRetiredError extends Error {}

export type PreparedMessage = {
  signature: string;
  text: string;
  thread?: string;
  authority?: string;
  late?: Parameters<RemoteApp["sendChat"]>[0]["onLateReceipt"];
  sessionId?: string;
  roomId?: string;
  sources: MobileComposerAttachment[];
  attachments: Awaited<ReturnType<typeof prepareMobileAttachments>>;
};
type InputServices = {
  current(): ReturnType<ResumableInputServices["current"]> & {
    roomId?: string;
    sessionId?: string;
    generation: number;
    revision: number;
    rooms: RoomPublic[];
    replacement?: { status: string };
    roomChange: CcRoomOpenRequest | null;
    creation: { clientRequestId: string } | null;
    turnQueue: boolean;
    changing: boolean;
    files: boolean;
    nativeModels: boolean;
    mode: MobileRemotePermissionMode;
  };
  /** The name shown for a model or connection. */
  modelLabel?(key: string): string;
  /** The Host has a message of this Session, so it is no longer an unused one. */
  finishCreation(sessionId?: string): void;
  clearUncertain(inputId: string): void;
  sessionPins: Map<string, string>;
  preparing: Map<string, number>;
  messages: Map<string, PreparedMessage>;
  queuedMessages: QueuedLocalMessages;
  uploads: Set<AbortController>;
  checkDelivery: NonNullable<RemoteApp["checkDelivery"]>;
  roomRecovery: RoomRecovery;
  composerGeneration?: number;
  sessionReads: MobileSessionReads;
  /** The call that queues this input on the Host, or nothing when it should be submitted. */
  queueWork?: (
    sessionId: string,
    inputId: string,
    text: string,
    payload: object,
    resend?: boolean,
  ) => Promise<(() => Promise<void>) | undefined>;
  socket: RemoteSocket;
  setNotice(message: string, inputId?: string): void;
  beginMobileUpload(
    metadata: MobileAttachmentSummary,
    generation: number,
    roomInput?: { roomId: string; inputId: string; sessionId?: string },
    resumable?: true,
  ): Promise<MobileUploadTicket>;
  selectSession: ResumableInputServices["selectSession"];
  waitForMessageAck(
    id: string,
    generation: number,
    revision: number,
  ): Promise<"queued" | undefined>;
  settleMessageAck(id: string, error?: Error): void;
};

/** One admission attempt. Re-read the selected scope after every asynchronous boundary. */
export async function sendMobileInput(
  {
    current,
    modelLabel,
    finishCreation,
    clearUncertain,
    sessionPins,
    preparing,
    messages,
    queuedMessages,
    uploads,
    checkDelivery,
    roomRecovery,
    composerGeneration,
    sessionReads,
    queueWork,
    socket,
    setNotice,
    beginMobileUpload,
    selectSession,
    waitForMessageAck,
    settleMessageAck,
  }: InputServices,
  input: Parameters<RemoteApp["sendChat"]>[0] & {
    bot?: import("@cjhyy/code-shell-core/session-v2").BotInput;
  },
): Promise<boolean> {
  const rejectLocal = (key: WebTranslationKey, params?: NoticeParams): false => {
    const reason = notifyLocal(setNotice, key, params);
    input.onRejected?.(reason);
    return false;
  };
  const reject = (reason: string): false => {
    setNotice(reason);
    input.onRejected?.(reason);
    return false;
  };
  if (
    (input.expectedSessionId &&
      (current().sessionId !== input.expectedSessionId || current().roomId)) ||
    (input.expectedRoomId && current().roomId !== input.expectedRoomId)
  ) {
    return rejectLocal("mobile.notice.sessionChanged");
  }
  // Verification is a read, including after reconnect or a capability downgrade.
  if (input.checkOnly) {
    const id = input.expectedRoomId ?? input.expectedSessionId;
    if (!id || !input.clientMessageId) return false;
    const status = await checkDelivery(
      input.expectedRoomId ? "room" : "session",
      id,
      input.clientMessageId,
    );
    if (status === "accepted") return true;
    if (status === "rejected") input.onRetired?.();
    if (status === "missing") input.onRetryable?.(input.clientMessageId);
    if (status === "unknown")
      notifyLocal(setNotice, "mobile.composer.sendUncertain", undefined, input.clientMessageId);
    return false;
  }
  if (current().changing) return rejectLocal("mobile.notice.permissionPending");
  const shownMode = current().mode;
  let permissionMode = input.permissionMode ?? shownMode;
  const text = input.text.trim();
  if (!text && input.attachments.length === 0) return rejectLocal("mobile.notice.emptyMessage");
  if (socket.status !== "online") return rejectLocal("mobile.notice.sendOffline");
  if (!current().files && input.attachments.some((attachment) => attachment.kind === "file"))
    return rejectLocal("mobile.notice.fileAttachmentsUnsupported");
  const refusePendingRoomSwitch = (roomId: string | undefined): boolean => {
    const pending = current().roomChange;
    if (!roomId || !pending?.switching || pending.roomId !== roomId) return false;
    rejectLocal("mobile.notice.settingsPending");
    return true;
  };
  if (refusePendingRoomSwitch(current().roomId)) return false;
  if (input.nativeConnectionId && (!current().nativeModels || current().roomId || input.modelKey)) {
    rejectLocal("mobile.notice.nativeModelUnsupported");
    // Refused before anything left the phone, unless this key was sent earlier.
    const id = input.clientMessageId;
    if (id && (sessionPins.has(id) || messages.has(id))) input.onUncertain?.(id);
    return false;
  }
  const creation = current().creation;
  const revision = current().revision;
  if (creation) {
    const created = await sessionReads.waitForCreation(creation.clientRequestId);
    if (!created || created !== current().sessionId || revision !== current().revision)
      return rejectLocal("mobile.notice.createUnconfirmed");
  }
  const replacement = current().replacement;
  if (replacement && replacement.status !== "complete")
    return rejectLocal("mobile.notice.sessionCreating");
  let connectionGeneration = current().generation;
  const conversationRevision = current().revision;
  const roomId = current().roomId;
  const sessionId =
    (input.clientMessageId ? sessionPins.get(input.clientMessageId) : undefined) ??
    current().sessionId;
  if (input.guideRunId && (roomId || input.command || input.goalInput || !queueWork))
    return rejectLocal("mobile.notice.checkSession");
  const clientMessageId = input.clientMessageId ?? newRequestId();
  // A room can confirm a message, but never that it did not arrive. So whoever holds a lost
  // one can end the wait for an answer.
  const forget = roomId
    ? () => {
        messages.delete(clientMessageId);
        clearUncertain(clientMessageId);
      }
    : undefined;
  const signature = JSON.stringify([
    text,
    roomId,
    input.command,
    input.bot,
    input.goalInput,
    input.turnModel,
    input.modelKey,
    input.nativeConnectionId,
    permissionMode,
    input.modelTraceSource,
  ]);
  const prepared = messages.get(clientMessageId);
  const thread = roomId ? current().rooms.find((r) => r.id === roomId)?.sessionId : undefined;
  const roomInput =
    roomId && roomRecovery.enabled(connectionGeneration)
      ? { roomId, inputId: clientMessageId, sessionId: thread }
      : undefined;
  if (prepared && !roomId) {
    const original = prepared.sessionId ?? sessionPins.get(clientMessageId);
    if (
      !original ||
      sessionId !== original ||
      (current().sessionId !== undefined && current().sessionId !== original)
    ) {
      notifyLocal(setNotice, "mobile.notice.verifyOriginal");
      input.onUncertain?.(clientMessageId);
      return false;
    }
  }
  if (
    prepared &&
    (prepared.signature !== signature ||
      prepared.sources.length !== input.attachments.length ||
      prepared.sources.some(
        (source, index) =>
          source.clientId !== input.attachments[index]?.clientId ||
          source.file !== input.attachments[index]?.file,
      ))
  ) {
    notifyLocal(setNotice, "mobile.notice.verifySend");
    input.onUncertain?.(clientMessageId, forget);
    return false;
  }
  if (prepared?.roomId) {
    if (
      prepared.authority !== roomRecovery.authority ||
      prepared.roomId !== roomId ||
      (prepared.thread && prepared.thread !== thread)
    )
      return rejectLocal("mobile.notice.verifyDevice");
    if (roomRecovery.enabled(connectionGeneration)) {
      if ((await checkDelivery("room", prepared.roomId, clientMessageId)) === "accepted")
        return true;
    } else {
      // Legacy web callers can rejoin an outstanding acknowledgement.
      // Do not send a second frame to recover a lost one.
      try {
        await waitForMessageAck(clientMessageId, connectionGeneration, conversationRevision);
        messages.delete(clientMessageId);
        return true;
      } catch (error) {
        if (error instanceof MessageRejectedError) {
          messages.delete(clientMessageId);
          input.onRetired?.();
          return reject(error.message);
        }
      }
    }
    input.onUncertain?.(clientMessageId, forget);
    return false;
  }
  let workScope: Awaited<ReturnType<MobileSessionReads["inputScope"]>> | undefined;
  const uncertainInput = () => {
    if (sessionId) sessionPins.set(clientMessageId, sessionId);
    input.onUncertain?.(clientMessageId);
    notifyLocal(setNotice, "mobile.composer.sendUncertain", undefined, clientMessageId);
    return false;
  };
  const finishWorkInput = (receipt: SessionInputReceipt | "queued") => {
    if (receipt === "queued") {
      // The Host has the content and its queue shows it from here on.
      finishCreation(sessionId);
      sessionReads.forgetInput(clientMessageId);
      messages.delete(clientMessageId);
      sessionPins.delete(clientMessageId);
      return true;
    }
    if (receipt.status !== "accepted" && receipt.status !== "rejected") return uncertainInput();
    sessionReads.forgetInput(clientMessageId);
    messages.delete(clientMessageId);
    sessionPins.delete(clientMessageId);
    if (receipt.status === "rejected") {
      input.onRetired?.();
      return reject(receipt.message);
    }
    finishCreation(sessionId);
    void sessionReads.refresh();
    return true;
  };
  if (!roomId) {
    if (!sessionId) return rejectLocal("mobile.notice.chooseSession");
    try {
      const receipt = await sessionReads.recoverInput(sessionId, clientMessageId);
      if (receipt) return finishWorkInput(receipt);
      if (sessionPins.has(clientMessageId)) return uncertainInput();
    } catch {
      return uncertainInput();
    }
    if (
      conversationRevision !== current().revision ||
      connectionGeneration !== current().generation
    )
      return rejectLocal("mobile.notice.checkSession");
    try {
      workScope = await sessionReads.inputScope(sessionId, input.expectedDraftKey);
    } catch (error) {
      if (error instanceof LocalInputError) return rejectLocal(error.key);
      return reject(error instanceof Error ? error.message : String(error));
    }
  }
  // Receipt recovery above remains available after reconnect, even if the
  // new Host no longer offers this command. Never downgrade it to text.
  if (
    input.goalInput &&
    (!workScope ||
      roomId ||
      input.command ||
      input.modelKey ||
      input.nativeConnectionId ||
      composerGeneration !== connectionGeneration)
  )
    return rejectLocal("mobile.notice.goalUnsupported");
  if (
    input.command &&
    (!workScope || roomId || input.modelKey || composerGeneration !== connectionGeneration)
  )
    return rejectLocal("mobile.notice.commandUnsupported");
  if (
    input.turnModel &&
    (!workScope ||
      roomId ||
      input.modelKey ||
      input.nativeConnectionId ||
      composerGeneration !== connectionGeneration)
  )
    return rejectLocal("mobile.notice.turnModelUnsupported");
  let attachments: Awaited<ReturnType<typeof prepareMobileAttachments>>;
  if (roomId && current().rooms.find((room) => room.id === roomId)?.observing) {
    return rejectLocal("mobile.notice.ccRoomObserving");
  }
  const upload = new AbortController();
  uploads.add(upload);
  const { largeUploads } = current();
  // A room without input receipts cannot prove which message a file belongs to.
  const resumable =
    largeUploads && (workScope || roomInput)
      ? resumableInput(
          { current, uploads, sessionReads, roomRecovery, selectSession, beginMobileUpload },
          {
            inputId: clientMessageId,
            sessionId: roomId ? undefined : sessionId,
            roomInput,
            draftKey: input.expectedDraftKey,
            models: input,
            cancel: input.cancelUpload,
            onProgress: input.onUploadProgress,
          },
          largeUploads,
        )
      : undefined;
  if (roomId) preparing.set(roomId, (preparing.get(roomId) ?? 0) + 1);
  try {
    attachments =
      prepared?.attachments ??
      (await prepareMobileAttachments(input.attachments, {
        beginUpload: (metadata) => {
          if (workScope) sessionReads.assertInputScope(workScope);
          return beginMobileUpload(metadata, connectionGeneration, roomInput);
        },
        prepareUploads: (uploads) =>
          workScope && sessionReads.prepareInputUploads(workScope, clientMessageId, uploads, input),
        fetch: (url, init) => {
          if (workScope) sessionReads.assertInputScope(workScope);
          return remotePlatform().fetch(url, init);
        },
        signal: upload.signal,
        resumable,
      }));
    if (resumable && input.cancelUpload?.aborted) throw new MobileUploadError("cancelled");
    // The verified tickets belong to this connection. Submission is held to it as before.
    if (resumable?.latest) {
      workScope = resumable.latest.scope;
      connectionGeneration = resumable.latest.generation;
      // An upload can take long. The message goes out with the mode shown when it does.
      if (permissionMode === shownMode) permissionMode = current().mode;
    }
  } catch (error) {
    if (error instanceof MobileUploadError) {
      if (error.problem === "connection" || error.problem === "left")
        input.onUploadPaused?.(clientMessageId, error.part);
      return rejectLocal(UPLOAD_PROBLEMS[error.problem]);
    }
    if (error instanceof LocalInputError) {
      const { key } = error;
      return rejectLocal("mobile.notice.attachmentSendFailed", (language) => ({
        error: translate(language, key),
      }));
    }
    return rejectLocal("mobile.notice.attachmentSendFailed", {
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    uploads.delete(upload);
    resumable?.close();
    if (roomId) {
      const remaining = (preparing.get(roomId) ?? 1) - 1;
      if (remaining > 0) preparing.set(roomId, remaining);
      else preparing.delete(roomId);
    }
  }
  /** The files are on the computer, and the message was not submitted with them. */
  const pauseUpload = () => {
    if (resumable?.latest) input.onUploadPaused?.(clientMessageId, arrivedPart(attachments));
  };
  if (refusePendingRoomSwitch(roomId)) {
    pauseUpload();
    return false;
  }
  if (resumable?.latest && conversationRevision !== current().revision) {
    pauseUpload();
    return rejectLocal("mobile.notice.uploadLeft");
  }
  if (
    conversationRevision !== current().revision ||
    (roomId &&
      !current().rooms.some((r) => r.id === roomId && r.sessionId === thread && !r.observing))
  )
    return rejectLocal("mobile.notice.selectionChanged");
  if (!roomId) {
    if (!workScope) return rejectLocal("mobile.notice.sendUnauthorized");
    let queueing = false;
    try {
      const picked = input.modelKey ?? input.nativeConnectionId;
      if (picked && input.expectedModel !== undefined)
        await sessionReads.saveModel(workScope, picked, input.expectedModel);
      const payload = {
        text,
        permissionMode,
        ...(input.bot && { bot: input.bot }),
        ...(input.goalInput && { goalInput: { ...input.goalInput } }),
        ...(input.turnModel && { turnModel: { ...input.turnModel } }),
        ...(input.command && { command: { ...input.command } }),
        attachments: attachments.map((attachment) => ({ ...attachment })),
        ...(input.modelKey ? { modelKey: input.modelKey } : {}),
        ...(input.nativeConnectionId ? { nativeConnectionId: input.nativeConnectionId } : {}),
        ...(input.modelTraceSource ? { modelTraceSource: input.modelTraceSource } : {}),
      };
      if (queueWork && !input.command && !input.goalInput) {
        sessionReads.assertInputScope(workScope);
        const post = await queueWork(
          workScope.sessionId,
          clientMessageId,
          text,
          payload,
          input.resend,
        );
        if (post) {
          queueing = true;
          await sessionReads.enqueueInput(workScope, clientMessageId, post);
          finishCreation(sessionId);
          return true;
        }
      }
      if (input.guideRunId) return rejectLocal("mobile.notice.checkSession");
      const receipt = await sessionReads.submitInput(
        workScope,
        clientMessageId,
        payload,
        input.resend,
      );
      return finishWorkInput(receipt);
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (error instanceof MobileInputNotRegistered) input.onRetryable?.(clientMessageId);
      if (error instanceof MobileModelMoved && error.model) {
        pauseUpload();
        return rejectLocal("mobile.notice.modelMovedTo", {
          model: modelLabel?.(error.model) ?? error.model,
        });
      }
      if (error instanceof MobileInputNotSent) {
        if (!(error instanceof MobileInputNotRegistered)) pauseUpload();
        return rejectLocal(error.key);
      }
      if (code === sessionInputConflict && input.resend) {
        // The key is taken: the original can have arrived after all. Read what became of it.
        try {
          const receipt = await sessionReads.recheckInput(workScope, clientMessageId, queueing);
          if (queueing && receipt !== "queued" && receipt.status === "missing") {
            // The queue took this key once and holds nothing for it: someone removed
            // the message before it ran, and the queue never takes the key again.
            sessionReads.forgetInput(clientMessageId);
            messages.delete(clientMessageId);
            sessionPins.delete(clientMessageId);
            input.onRetired?.();
            return rejectLocal("mobile.notice.queueRemoved");
          }
          return finishWorkInput(receipt);
        } catch {
          return uncertainInput();
        }
      }
      if (code === -32602 || code === sessionInputConflict)
        return reject(error instanceof Error ? error.message : String(error));
      return uncertainInput();
    }
  }
  const summaries = attachments.map(({ name, mime, size }) => ({ name, mime, size }));
  messages.set(clientMessageId, {
    signature,
    text,
    thread,
    authority: roomRecovery.authority,
    late: input.onLateReceipt,
    sessionId,
    roomId,
    sources: input.attachments.map((source) => ({ ...source })),
    attachments,
  });
  const acknowledged = waitForMessageAck(
    clientMessageId,
    connectionGeneration,
    conversationRevision,
  );
  const queued = socket.send(
    {
      type: "session-v2/rooms/send",
      ...(roomInput?.sessionId && { expectedSessionId: roomInput.sessionId }),
      roomId,
      text,
      clientMessageId,
      attachments,
      ...(current().turnQueue ? ({ queue: true } as const) : {}),
    },
    connectionGeneration,
  );
  if (!queued) {
    if (!prepared) messages.delete(clientMessageId);
    settleMessageAck(clientMessageId, new Error(t("mobile.notice.sendConnectionChanged")));
    await acknowledged.catch(() => undefined);
    pauseUpload();
    return rejectLocal("mobile.notice.sendConnectionChanged");
  }
  let admission: "queued" | undefined;
  try {
    admission = await acknowledged;
  } catch (error) {
    // Only an explicit host rejection proves the message was not admitted.
    const retired = error instanceof MessageRetiredError;
    if (retired) input.onRetired?.();
    const uncertain = !retired && !(error instanceof MessageRejectedError);
    if (!uncertain) messages.delete(clientMessageId);
    if (uncertain) input.onUncertain?.(clientMessageId, forget);
    if (error instanceof MessageRejectedError && error.occupied) {
      input.onRetryable?.(clientMessageId);
      return false;
    }
    if (!retired && !uncertain)
      return reject(error instanceof Error ? error.message : String(error));
    notifyLocal(
      setNotice,
      retired ? "mobile.historyRecovery.noReplay" : "mobile.composer.sendUncertain",
      undefined,
      retired ? undefined : clientMessageId,
    );
    return false;
  }
  messages.delete(clientMessageId);
  if (admission === "queued") {
    // Admitted but not run: the Host lists it in queue.state. Its user line
    // appears only when the Host actually starts it (deferred chat.accepted
    // for sessions, the persisted room message for CLI rooms).
    queuedMessages.remember(clientMessageId, {
      text,
      attachments: summaries,
      target: { kind: "room", roomId },
    });
  }
  return true;
}
