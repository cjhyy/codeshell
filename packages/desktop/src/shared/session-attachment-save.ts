import type { DesktopHostIdentity } from "./desktop-host-protocol.js";

type Refused = { status: "missing" | "unavailable" | "denied" };

/** The renderer only names an Item attachment. Main keeps the picked path. */
export type SessionAttachmentPick =
  | { status: "picked"; ticket: string }
  | { status: "cancelled" }
  | Refused;
export type SessionAttachmentWrite = { status: "saved" } | Refused;

export interface SessionAttachmentSaveBridge {
  /** Opens the native save dialog for one registered original. */
  pick(address: unknown): Promise<SessionAttachmentPick>;
  /** Writes the picked original after the renderer rechecked its click. */
  commit(ticket: string): Promise<SessionAttachmentWrite>;
  /** Drops a picked save whose click went stale. */
  release(ticket: string): Promise<void>;
}

/** Private Main-to-Host calls; never registered on a renderer port. */
export interface SessionAttachmentSaveOperations {
  "sessionAttachments/prepare": {
    input: { caller: DesktopHostIdentity; address: unknown };
    result: { status: "ok"; ticket: string; name: string } | Refused;
  };
  "sessionAttachments/write": {
    input: { caller: DesktopHostIdentity; ticket: string; filePath: string };
    result: SessionAttachmentWrite;
  };
  "sessionAttachments/release": {
    input: { caller: DesktopHostIdentity; ticket: string };
    result: void;
  };
}
