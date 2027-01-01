import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import type { SessionDirectoryService } from "@cjhyy/code-shell-host/session-v2";
import type { BusinessMethods } from "../../host/composition/business-calls.js";
import type { SessionReadAuthority, sessionV2Methods } from "./session-v2-methods.js";
import { HostRevokedError } from "./authority.js";

/** Main checks device trust. The private port additionally proves the exact
 * principal and gateway grant on every read, claim and resolution. */
export function mobileQueueOperations(
  service: SessionDirectoryService,
  sessions: Pick<ReturnType<typeof sessionV2Methods>, "boundQueue">,
  authority: (id: string, check: () => void) => SessionReadAuthority,
  hostId: () => Promise<string>,
  idle: (id: string) => Promise<boolean>,
): Pick<BusinessMethods, "session/mobileQueueHeads" | "session/mobileQueueDispatch"> {
  return {
    async "session/mobileQueueHeads"() {
      return (await service.dispatchHeads()).filter((h) => h.dispatchId.startsWith("mobile:"));
    },
    async "session/mobileQueueDispatch"({ head, action }, grant) {
      if (
        !head.dispatchId.startsWith("mobile:") ||
        !["read", "claim", "resolve"].includes(action.kind)
      )
        throw new HostRevokedError();
      const ctx = authority(head.dispatchId.slice("mobile:".length), grant.assertCurrent);
      if (
        ctx.dispatchId !== head.dispatchId ||
        ctx.principal !== head.principal ||
        (ctx.queueGrant ?? null) !== head.grant
      )
        throw new HostRevokedError();
      const snapshot = await sessions.boundQueue(
        { ...ctx, hostClaim: true, permit: grant.permit },
        { hostId: await hostId(), sessionId: head.sessionId, action },
        idle,
      );
      return sessionV3["session-v2/sessions/queue"].result.parse(snapshot);
    },
  };
}
