import { mobileUploadNoSpace, sessionAccessRevoked } from "@cjhyy/code-shell-core/session-v2";
import type {
  MobileAttachment,
  MobileAttachmentSummary,
  MobileLargeUploads,
} from "@cjhyy/code-shell-core";
import {
  discardUploads,
  MobileUploadError,
  MobileUploadInterrupted,
  type MobileUploadPart,
  type MobileResumableUpload,
  type MobileUploadProgress,
  type MobileUploadTicket,
} from "../lib/mobileChunkUpload.js";
import { remotePlatform } from "../lib/platform.js";
import { MobileSessionTransportError } from "../session/mobileSession.js";
import { LocalInputError, type MobileSessionReads } from "./mobileSessionReads.js";
import type { RoomRecovery } from "./roomRecovery.js";

type Scope = Awaited<ReturnType<MobileSessionReads["inputScope"]>>;
type RoomInput = { roomId: string; inputId: string; sessionId?: string };

export interface ResumableInputServices {
  current(): {
    online: boolean;
    /** The person left this computer. Nothing here continues. */
    closed?: boolean;
    largeUploads?: MobileLargeUploads;
    generation: number;
    revision: number;
    sessionId?: string;
    roomId?: string;
  };
  uploads: Set<AbortController>;
  sessionReads: Pick<
    MobileSessionReads,
    "authorityKey" | "inputScope" | "getSnapshot" | "prepareInputUploads"
  >;
  roomRecovery: Pick<RoomRecovery, "authority" | "enabled">;
  selectSession(sessionId: string, generation: number): void;
  beginMobileUpload(
    metadata: MobileAttachmentSummary,
    generation: number,
    roomInput?: RoomInput,
    resumable?: true,
  ): Promise<MobileUploadTicket>;
}

/** The files of one message, sent to one conversation of one computer. */
interface ResumableInput {
  inputId: string;
  sessionId?: string;
  roomInput?: RoomInput;
  draftKey?: string;
  models: Parameters<MobileSessionReads["prepareInputUploads"]>[3];
  cancel?: AbortSignal;
  onProgress?(progress: MobileUploadProgress): void;
}

const POLL_MS = 300;
/** The computer drops an upload after this silence, so waiting longer is pointless. */
const MAX_WAIT_MS = 30 * 60 * 1000;
/** A selection that is still being restored on a new connection. */
const RESTORING = new Set([
  "mobile.notice.chooseSession",
  "mobile.notice.sendConnectionChanged",
  "mobile.notice.sendOffline",
]);
const errorCode = (error: unknown) =>
  error && typeof error === "object" && "code" in error ? error.code : undefined;

/** What this computer offers, or nothing when it is silent or unreadable. */
export function readLargeUploads(value: unknown): MobileLargeUploads | undefined {
  const { maxBytes, chunkBytes } = (value ?? {}) as Partial<MobileLargeUploads>;
  const size = (bytes: unknown): bytes is number =>
    Number.isSafeInteger(bytes) && Number(bytes) > 0;
  return size(maxBytes) && size(chunkBytes) ? { maxBytes, chunkBytes } : undefined;
}

/** Files that arrived whole while their message could not leave. */
export function arrivedPart(attachments: MobileAttachment[]): MobileUploadPart {
  const files = attachments.filter((file) => file.transport === "upload");
  const total = files.reduce((sum, { size }) => sum + size, 0);
  return {
    sent: total,
    total,
    at: Date.now(),
    release: () =>
      discardUploads(
        (url, init) => remotePlatform().fetch(url, init),
        files.map(({ uploadId }) => `/api/mobile/uploads/${uploadId}`),
      ),
  };
}

/**
 * Only the upload may move to another connection of the same device: nothing
 * has been submitted yet. `latest` is the connection whose tickets were
 * verified, and the one message submission must still find in place. Leaving
 * the conversation stops it at once; what arrived waits for the same message.
 */
export function resumableInput(
  services: ResumableInputServices,
  input: ResumableInput,
  limits: MobileLargeUploads,
): MobileResumableUpload & {
  readonly latest?: { generation: number; scope?: Scope };
  close(): void;
} {
  const { current, uploads, sessionReads, roomRecovery } = services;
  const { inputId, sessionId, roomInput } = input;
  const authority = () => (roomInput ? roomRecovery.authority : sessionReads.authorityKey());
  const started = { ...current(), authority: authority() };
  let latest: { generation: number; scope?: Scope } | undefined;
  let selectedOn = started.generation;
  let lost = new AbortController();
  const stop = new AbortController();
  const cancel = () => stop.abort();
  if (input.cancel?.aborted) cancel();
  input.cancel?.addEventListener("abort", cancel);
  let watch: ReturnType<typeof setInterval> | undefined;

  const assertOpen = () => {
    const now = current();
    if (now.closed) throw new LocalInputError("mobile.notice.remoteClosed");
    if (authority() && authority() !== started.authority)
      throw new LocalInputError("mobile.notice.verifyDevice");
    if (
      now.revision !== started.revision ||
      now.roomId !== started.roomId ||
      now.sessionId !== started.sessionId
    )
      throw new MobileUploadError("left");
  };

  /** Undefined while the connection or the selection is not ready again. */
  const open = async (): Promise<Scope | "room" | undefined> => {
    assertOpen();
    const now = current();
    if (!now.online || !authority()) return;
    // The computer changed its version while the phone was away. A new send finds out what it takes.
    if (!now.largeUploads) throw new MobileUploadError("connection");
    if (roomInput) return roomRecovery.enabled(now.generation) ? "room" : undefined;
    const phase = sessionReads.getSnapshot().selection?.phase;
    if (phase === "denied" || phase === "unregistered" || phase === "upgrade")
      throw new LocalInputError("mobile.notice.sendUnauthorized");
    if (phase === "fresh" && selectedOn !== now.generation) {
      // Nothing is stored of a new Session. Its computer passes it on by request.
      services.selectSession(sessionId!, now.generation);
      selectedOn = now.generation;
    }
    try {
      return await sessionReads.inputScope(sessionId!, input.draftKey);
    } catch (error) {
      if (error instanceof LocalInputError && RESTORING.has(error.key)) return;
      throw error;
    }
  };

  return {
    ...limits,
    get latest() {
      return latest;
    },
    cancel: stop.signal,
    onProgress: input.onProgress,
    close() {
      clearInterval(watch);
      input.cancel?.removeEventListener("abort", cancel);
      uploads.delete(lost);
    },
    async connect() {
      // Many actions change the selection. None of them has to know about uploads.
      watch ??= setInterval(() => {
        try {
          assertOpen();
        } catch (error) {
          clearInterval(watch);
          if (error instanceof MobileUploadError) stop.abort(error);
        }
      }, POLL_MS);
      const deadline = Date.now() + MAX_WAIT_MS;
      let opened: Scope | "room" | undefined;
      let generation = current().generation;
      while (!(opened = await open()) || generation !== current().generation) {
        stop.signal.throwIfAborted();
        if (Date.now() > deadline) throw new MobileUploadError("connection");
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        generation = current().generation;
      }
      const scope = opened === "room" ? undefined : opened;
      latest = { generation, scope };
      uploads.delete(lost);
      lost = new AbortController();
      uploads.add(lost);
      const { signal } = lost;
      return {
        lost: signal,
        fetch: (url, init) => remotePlatform().fetch(url, init),
        current: () => {
          const now = current();
          return (
            !signal.aborted &&
            now.online &&
            now.generation === generation &&
            now.revision === started.revision
          );
        },
        async prepare(files) {
          try {
            if (!scope) {
              const tickets: MobileUploadTicket[] = [];
              for (const file of files)
                tickets.push(await services.beginMobileUpload(file, generation, roomInput, true));
              return tickets;
            }
            const tickets = await sessionReads.prepareInputUploads(
              scope,
              inputId,
              files,
              input.models,
              true,
            );
            if (!tickets) throw new MobileUploadError("tooLarge");
            return tickets;
          } catch (error) {
            if (errorCode(error) === mobileUploadNoSpace) throw new MobileUploadError("noSpace");
            // A new connection can ask before the computer has restored its selection.
            if (
              error instanceof LocalInputError ||
              error instanceof MobileSessionTransportError ||
              errorCode(error) === sessionAccessRevoked
            )
              throw new MobileUploadInterrupted(error instanceof Error ? error.message : "");
            throw error;
          }
        },
      };
    },
  };
}
