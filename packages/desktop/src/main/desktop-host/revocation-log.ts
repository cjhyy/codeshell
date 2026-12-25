import {
  DesktopHostErrors,
  type DesktopHostIdentity,
  type DesktopHostRevocation,
} from "../../shared/desktop-host-protocol.js";
import { isDesktopSessionId } from "../../shared/disk-session-query.js";
import { dlog } from "../desktop-logger.js";
import { HostRevokedError } from "./authority.js";

const REPEAT_MS = 5_000;
const MAX_KEYS = 256;
const recent = new Map<string, { until: number; suppressed: number }>();

export interface RevocationRecord {
  /** Which code path answered -32010. */
  source:
    | "port"
    | "port_refused"
    | "port_detached"
    | "legacy_ipc"
    | "legacy_host"
    | "quick_chat_ipc"
    | "phone_live"
    | "phone_session"
    | "phone_queue";
  /** A method this Host knows, never text taken from an unknown request. */
  method: string;
  reason: DesktopHostRevocation;
  requestId?: unknown;
  sessionId?: unknown;
  identity?: Pick<DesktopHostIdentity, "webContentsId" | "frameGeneration">;
  delivery?: string;
}

/**
 * Record one -32010 reply. A client may repeat the same refused call quickly,
 * so an identical refusal is written at most once per interval together with
 * how many were left out. Parameters and content are never accepted here.
 */
export function logRevocation(record: RevocationRecord, now = performance.now()): void {
  const { source, method, reason, identity, delivery } = record;
  const sessionId = isDesktopSessionId(record.sessionId) ? record.sessionId : undefined;
  const key = JSON.stringify([
    source,
    method,
    reason,
    sessionId,
    identity?.webContentsId,
    identity?.frameGeneration,
  ]);
  const previous = recent.get(key);
  if (previous && now < previous.until) {
    previous.suppressed++;
    return;
  }
  recent.delete(key);
  if (recent.size >= MAX_KEYS) recent.delete(recent.keys().next().value!);
  recent.set(key, { until: now + REPEAT_MS, suppressed: 0 });
  const { requestId } = record;
  dlog("desktop-host", "desktop_host.revoked", {
    code: DesktopHostErrors.revoked,
    source,
    method,
    reason,
    ...(typeof requestId === "number" && { requestId }),
    ...(typeof requestId === "string" && { requestId: requestId.slice(0, 64) }),
    ...(sessionId && { sessionId }),
    ...(identity && {
      webContentsId: identity.webContentsId,
      frameGeneration: identity.frameGeneration,
    }),
    ...(delivery && { delivery }),
    ...(previous?.suppressed && { suppressed: previous.suppressed }),
  });
}

/**
 * The reply of a workbench command that failed without an RPC error of its
 * own. The code stays "authority revoked", which clients read as an unknown
 * outcome; the reason tells a real withdrawal from any other failure.
 */
export function failedCommand(
  error: unknown,
  record: Omit<RevocationRecord, "reason" | "delivery">,
) {
  const reason = error instanceof HostRevokedError ? error.reason : "command_failed";
  logRevocation({ ...record, reason });
  return {
    code: DesktopHostErrors.revoked,
    message: error instanceof Error ? error.message : "Command unavailable",
    data: { reason },
  };
}

/** Tests share one process; forget earlier intervals. */
export function resetRevocationLog(): void {
  recent.clear();
}
