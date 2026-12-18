import type {
  SessionV3Method,
  SessionV3Params,
  SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import type { Receiver } from "@cjhyy/code-shell-session-client";
import type { DesktopHostDelivery } from "./desktop-host-protocol.js";

// Error properties are lost across contextBridge. Only transfer the public code
// and (for input) which side of postMessage failed, never Host error.data.
export type SessionReply<M extends SessionV3Method> =
  | { ok: true; result: SessionV3Result<M> }
  | { ok: false; code: number; delivery?: DesktopHostDelivery };
export type SessionRequest = <M extends SessionV3Method>(
  method: M,
  params: SessionV3Params<M>,
) => Promise<SessionReply<M>>;
export type DesktopSessionEvent =
  | {
      type: "ready";
      frameGeneration: number;
      request: SessionRequest;
      retireSession(sessionId: string): void;
    }
  | { type: "registered"; sessionId: string }
  | { type: "notice"; notice: Parameters<Receiver["notice"]>[0] }
  | { type: "disconnected" | "unbound" | "unavailable" };
export interface DesktopSessionBridge {
  readonly unassignedProject: string;
  /** Allocate a new native draft only. Existing ids can never be marked fresh. */
  createDraftId(projectId?: string | null): string;
  listen(receive: (event: DesktopSessionEvent) => void): () => void;
}
