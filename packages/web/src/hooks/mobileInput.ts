import { sessionInputConflict, type SessionInputReceipt } from "@cjhyy/code-shell-core/session-v2";
import type {
  MobileAttachmentSummary,
  RoomPublic,
  MobileRemotePermissionMode,
} from "@cjhyy/code-shell-core";
import {
  LocalInputError,
  MobileInputNotSent,
  type MobileSessionReads,
} from "./mobileSessionReads.js";
import {
  prepareMobileAttachments,
  type MobileComposerAttachment,
  type MobileUploadTicket,
} from "../lib/mobileAttachments.js";
import { remotePlatform } from "../lib/platform.js";
import { t, translate, type WebTranslationKey } from "../i18n/translate.js";
import { notifyLocal, type NoticeParams } from "./useRemoteNotice.js";
import type { RemoteApp } from "./remoteAppTypes.js";
import type { RemoteSocket } from "./useRemoteSocket.js";
import type { ChatAction } from "./remoteChatReducer.js";
import type { QueuedLocalMessages } from "./turnQueueState.js";
import type { RoomRecovery } from "./roomRecovery.js";
import type { CcRoomOpenRequest } from "./ccRoomSettingsRequests.js";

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
  current(): {
    roomId?: string;
    sessionId?: string;
    generation: number;
    revision: number;
    outputGeneration: number;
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
  finishCreation(): void;
  sessionPins: Map<string, string>;
  fences: Set<string>;
  preparing: Map<string, number>;
  messages: Map<string, PreparedMessage>;
  queuedMessages: QueuedLocalMessages;
  uploads: Set<AbortController>;
  checkDelivery: NonNullable<RemoteApp["checkDelivery"]>;
  roomRecovery: RoomRecovery;
  composerGeneration?: number;
  sessionReads?: MobileSessionReads;
  socket: RemoteSocket;
  setNotice(message: string, inputId?: string): void;
  dispatchChat(action: ChatAction): void;
  beginMobileUpload(
    metadata: MobileAttachmentSummary,
    generation: number,
    roomInput?: { roomId: string; inputId: string; sessionId?: string },
  ): Promise<MobileUploadTicket>;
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
    finishCreation,
    sessionPins,
    fences,
    preparing,
    messages,
    queuedMessages,
    uploads,
    checkDelivery,
    roomRecovery,
    composerGeneration,
    sessionReads,
    socket,
    setNotice,
    dispatchChat,
    beginMobileUpload,
    waitForMessageAck,
    settleMessageAck,
  }: InputServices,
  input: Parameters<RemoteApp["sendChat"]>[0],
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
  const permissionMode = input.permissionMode ?? current().mode;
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
    if (input.clientMessageId) input.onUncertain?.(input.clientMessageId);
    return false;
  }
  const creation = current().creation;
  const revision = current().revision;
  if (creation) {
    const created = await sessionReads?.waitForCreation(creation.clientRequestId);
    if (!created || created !== current().sessionId || revision !== current().revision)
      return rejectLocal("mobile.notice.createUnconfirmed");
  }
  const replacement = current().replacement;
  if (replacement && replacement.status !== "complete")
    return rejectLocal("mobile.notice.sessionCreating");
  finishCreation();
  const connectionGeneration = current().generation;
  const conversationRevision = current().revision;
  const outputWriteGeneration = current().outputGeneration;
  const roomId = current().roomId;
  const sessionId =
    (input.clientMessageId ? sessionPins.get(input.clientMessageId) : undefined) ??
    current().sessionId;
  const rejectIfHistoryFenced = () => {
    if (roomId || !sessionId || !fences.has(sessionId)) return false;
    input.onRejected?.(t("mobile.notice.historyPending"));
    return true;
  };
  if (rejectIfHistoryFenced()) return false;
  const clientMessageId =
    input.clientMessageId ??
    globalThis.crypto?.randomUUID?.() ??
    `mobile-message-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const signature = JSON.stringify([
    text,
    roomId,
    input.command,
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
    input.onUncertain?.(clientMessageId);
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
    input.onUncertain?.(clientMessageId);
    return false;
  }
  let workScope: Awaited<ReturnType<MobileSessionReads["inputScope"]>> | undefined;
  const uncertainInput = () => {
    if (sessionId) sessionPins.set(clientMessageId, sessionId);
    input.onUncertain?.(clientMessageId);
    notifyLocal(setNotice, "mobile.composer.sendUncertain", undefined, clientMessageId);
    return false;
  };
  const finishWorkInput = (receipt: SessionInputReceipt) => {
    if (receipt.status !== "accepted" && receipt.status !== "rejected") return uncertainInput();
    sessionReads?.forgetInput(clientMessageId);
    messages.delete(clientMessageId);
    sessionPins.delete(clientMessageId);
    if (receipt.status === "rejected") {
      input.onRetired?.();
      return reject(receipt.message);
    }
    void sessionReads?.refresh();
    return true;
  };
  if (sessionReads && !roomId) {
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
  if (roomId) preparing.set(roomId, (preparing.get(roomId) ?? 0) + 1);
  try {
    attachments =
      prepared?.attachments ??
      (await prepareMobileAttachments(input.attachments, {
        beginUpload: (metadata) => {
          if (workScope) sessionReads?.assertInputScope(workScope);
          return beginMobileUpload(metadata, connectionGeneration, roomInput);
        },
        prepareUploads: (uploads) =>
          workScope &&
          sessionReads?.prepareInputUploads(workScope, clientMessageId, uploads, input),
        fetch: (url, init) => {
          if (workScope) sessionReads?.assertInputScope(workScope);
          return remotePlatform().fetch(url, init);
        },
        signal: upload.signal,
      }));
  } catch (error) {
    if (outputWriteGeneration !== current().outputGeneration) {
      input.onRetired?.();
      notifyLocal(setNotice, "mobile.historyRecovery.noReplay");
      return false;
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
    if (roomId) {
      const remaining = (preparing.get(roomId) ?? 1) - 1;
      if (remaining > 0) preparing.set(roomId, remaining);
      else preparing.delete(roomId);
    }
  }
  if (refusePendingRoomSwitch(roomId)) return false;
  if (outputWriteGeneration !== current().outputGeneration) {
    input.onRetired?.();
    return false;
  }
  if (
    conversationRevision !== current().revision ||
    (roomId &&
      !current().rooms.some((r) => r.id === roomId && r.sessionId === thread && !r.observing))
  )
    return rejectLocal("mobile.notice.selectionChanged");
  if (rejectIfHistoryFenced()) return false;
  if (sessionReads && !roomId) {
    if (!workScope) return rejectLocal("mobile.notice.sendUnauthorized");
    try {
      const receipt = await sessionReads.submitInput(workScope, clientMessageId, {
        text,
        permissionMode,
        ...(input.goalInput && { goalInput: { ...input.goalInput } }),
        ...(input.turnModel && { turnModel: { ...input.turnModel } }),
        ...(input.command && { command: { ...input.command } }),
        attachments: attachments.map((attachment) => ({ ...attachment })),
        ...(input.modelKey ? { modelKey: input.modelKey } : {}),
        ...(input.nativeConnectionId ? { nativeConnectionId: input.nativeConnectionId } : {}),
        ...(input.modelTraceSource ? { modelTraceSource: input.modelTraceSource } : {}),
      });
      return finishWorkInput(receipt);
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (error instanceof MobileInputNotSent) return rejectLocal(error.key);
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
  let queued: boolean;
  const hostQueue = current().turnQueue ? ({ queue: true } as const) : {};
  if (roomId) {
    // NO optimistic echo for rooms: RoomManager persists the user line and
    // broadcasts it back to every client (incl. us) as a `room.message`,
    // which the reducer renders. Echoing locally too would double the
    // bubble. The broadcast round-trips over loopback/LAN ~instantly.
    queued = socket.send(
      {
        type: "room.send",
        ...(roomInput?.sessionId && { expectedSessionId: roomInput.sessionId }),
        roomId,
        text,
        clientMessageId,
        attachments,
        ...hostQueue,
      },
      connectionGeneration,
    );
  } else {
    queued = socket.send(
      {
        type: "chat.send",
        permissionMode,
        ...(input.modelKey ? { modelKey: input.modelKey } : {}),
        ...(input.nativeConnectionId ? { nativeConnectionId: input.nativeConnectionId } : {}),
        ...(input.modelTraceSource ? { modelTraceSource: input.modelTraceSource } : {}),
        text,
        sessionId,
        clientMessageId,
        attachments,
        ...(sessionId ? hostQueue : {}),
      },
      connectionGeneration,
    );
  }
  if (!queued) {
    if (!prepared) messages.delete(clientMessageId);
    settleMessageAck(clientMessageId, new Error(t("mobile.notice.sendConnectionChanged")));
    await acknowledged.catch(() => undefined);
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
    if (uncertain) input.onUncertain?.(clientMessageId);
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
      target: roomId ? { kind: "room", roomId } : { kind: "session", sessionId: sessionId! },
    });
    return true;
  }
  if (
    !roomId &&
    conversationRevision === current().revision &&
    !current().roomId &&
    (sessionId === undefined || current().sessionId === sessionId)
  ) {
    // Sessions don't echo the user turn back over the stream, so add the
    // local bubble only after the server has accepted this exact message.
    dispatchChat({ kind: "user", text, attachments: summaries, clientMessageId });
  }
  return true;
}
