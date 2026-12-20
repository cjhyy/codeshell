import type { SessionV3Result } from "@cjhyy/code-shell-core/session-v2";
import { isDesktopSessionId } from "../../shared/disk-session-query.js";
import { HostRevokedError, type HostRequestContext } from "./authority.js";
import { InvalidParams } from "./server.js";
import type { sessionV2Methods } from "./session-v2-methods.js";
import type { SessionCreation } from "./session-creation.js";

const open = "session-v2/sessions/open";

// Bind the command to the same port, project and history grant as a visible open.
// The worker verifies the journal and resolves event boundaries under its own lock.
export function contextForks(
  reads: Pick<ReturnType<typeof sessionV2Methods>, "reads" | "checkDelivery">,
  creation: SessionCreation,
  hostId: () => Promise<string>,
) {
  return async (ctx: HostRequestContext, params: Record<string, unknown>) => {
    const { mode, sourceSessionId } = params;
    if (mode !== "summary" && mode !== "selection") throw new InvalidParams();
    const reader = reads.reads.get(open);
    if (!reader || ctx.sessionProtocol !== 3) throw new HostRevokedError();
    if (params.targetSessionId !== undefined || params.ranges !== undefined)
      throw new InvalidParams();
    const opened = (await reader.run(ctx, {
      hostId: await hostId(),
      sessionId: sourceSessionId,
      initialTurnsPage: { limit: 1, itemsView: "notLoaded" },
    })) as SessionV3Result<typeof open>;
    const check = () => {
      ctx.assertCurrent();
      reads.checkDelivery(opened);
    };
    check();
    const { session, incarnation, watermark } = opened;
    if (
      session.sessionId !== sourceSessionId ||
      session.archivedAt !== undefined ||
      session.parentSessionId ||
      session.source.origin === "cli-room" ||
      session.runState === "running" ||
      session.runState === "waiting"
    )
      throw new HostRevokedError();
    if (
      mode === "selection" &&
      (params.incarnation !== incarnation ||
        params.watermark !== watermark ||
        !Array.isArray(params.turnIds))
    )
      throw new InvalidParams();
    return {
      params: { ...params, incarnation },
      check,
      async register(result: unknown) {
        check();
        if (
          !result ||
          typeof result !== "object" ||
          !("mode" in result) ||
          result.mode !== mode ||
          !("sessionId" in result) ||
          !isDesktopSessionId(result.sessionId)
        )
          throw new HostRevokedError();
        await creation.contextFork(result.sessionId, session, mode);
      },
    };
  };
}
