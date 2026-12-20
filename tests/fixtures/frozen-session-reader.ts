import { SessionV2Reader, type SessionV2Request } from "../../packages/web/src/session-v2.js";

/** Bound by the caller to the Host identity from the authenticated connection.
 * Replacing the message connection keeps only this reader's scoped progress. */
export function createMobileSessionV2Reader(hostId: string, request: SessionV2Request) {
  const reader = new SessionV2Reader(true);
  reader.attach(request, hostId);
  return {
    reader,
    reconnect(next: SessionV2Request) {
      reader.attach(next, hostId);
    },
    disconnect() {
      reader.attach(undefined);
    },
  };
}
