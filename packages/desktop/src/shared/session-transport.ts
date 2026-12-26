import type {
  SessionAttachmentParamsV3,
  SessionInputReceipt,
  SessionV3Method,
  SessionV3Params,
  SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import type { Receiver } from "@cjhyy/code-shell-session-client";
import type { DesktopHostDelivery } from "./desktop-host-protocol.js";

/** A submission receipt is available before the turn's terminal result. */
export type WorkInputResult =
  | { ok: true; accepted: true; turnId: string; reason?: never; text?: never;
      receipt: Extract<SessionInputReceipt, { status: "accepted" }> }
  | { ok: false; reason: "input_rejected"; text: string;
      receipt: Extract<SessionInputReceipt, { status: "rejected" }> };

export type ExternalSendResult = WorkInputResult | {
  ok: boolean; reason?: string; text?: string; streamed?: boolean; code?: string;
};

// Error properties are lost across contextBridge. Only transfer the public code
// and (for input) which side of postMessage failed, never Host error.data.
export type SessionReply<M extends SessionV3Method> =
  | { ok: true; result: SessionV3Result<M> }
  | { ok: false; code: number; delivery?: DesktopHostDelivery };
export type SessionRequest = <M extends SessionV3Method>(
  method: M,
  params: SessionV3Params<M>,
) => Promise<SessionReply<M>>;
// Desktop-only original read on the bound v3 port: one Item's attachment,
// addressed by its five public ids. Never a path, leaf or digest.
export const desktopSessionAttachmentMethod = "sessions/readAttachment";
/** One reply frame: the existing per-attachment cap, never counted as history. */
export const desktopSessionAttachmentBytes = 20 * 1024 * 1024;
export type SessionAttachmentReply =
  | { status: "ok"; name: string; mime: string; bytes: Uint8Array }
  | { status: "missing" | "unavailable" | "denied" };
export type ReadSessionAttachment = (
  address: SessionAttachmentParamsV3,
) => Promise<SessionAttachmentReply>;
/** Sessions that are listed again after their directory was lost or damaged. */
export type SessionsRestored = import("@cjhyy/code-shell-host/session-v2").RestoreProgress;
export type DesktopSessionEvent =
  | {
      type: "ready";
      frameGeneration: number;
      request: SessionRequest;
      retireSession(sessionId: string): void;
      /** Present only when this port's Host offers the read. */
      readAttachment?: ReadSessionAttachment;
    }
  | { type: "registered"; sessionId: string }
  | { type: "restored"; progress: SessionsRestored }
  | { type: "notice"; notice: Parameters<Receiver["notice"]>[0] }
  | { type: "disconnected" | "unbound" | "unavailable" };
export interface DesktopSessionBridge {
  readonly unassignedProject: string;
  /** Allocate a new native draft only. Existing ids can never be marked fresh. */
  createDraftId(projectId?: string | null): string;
  discardDraft(sessionId: string): Promise<void>;
  /** Undefined until the workbench has negotiated this port. */
  listProject(
    projectId: string,
    limit: number,
  ): Promise<SessionV3Result<"session-v2/sessions/list"> | undefined>;
  listen(receive: (event: DesktopSessionEvent) => void): () => void;
}
