import { randomUUID } from "node:crypto";
import { SessionCommandQueue, SessionCommandStopped } from "@cjhyy/code-shell-host/session-v2";
import { isDesktopSessionId } from "../../shared/disk-session-query.js";
import {
  externalRendererMethods,
  type ExternalRendererMethod,
} from "../../shared/external-runtime-rpc.js";
import { InvalidParams, type DesktopHostMethod } from "../../main/desktop-host/server.js";
import { HostRevokedError, type HostRequestContext } from "../../main/desktop-host/authority.js";
import type { ExternalWorkbenchRequest } from "../../main/desktop-host/ingress-wire.js";

export function externalRuntimeWorkbench(
  start: (request: ExternalWorkbenchRequest, current: () => void) => Promise<unknown>,
  live: (
    method: Exclude<ExternalRendererMethod, "external/start">,
    params: Record<string, unknown>,
    ctx: HostRequestContext,
  ) => Promise<unknown>,
  commands = new SessionCommandQueue(),
  visible: (sessionId: string) => Promise<boolean> = async () => false,
) {
  /** External inputs keep the same per-Session order as native ones. */
  const inOrder: typeof live = (method, params, ctx) => {
    const sessionId = params.sessionId as string;
    // Interrupt is fenced by the lifecycle only after it verifies the run.
    if (!ctx.historical && method === "external/stop") commands.stop(sessionId);
    if (method !== "external/send" || ctx.progress) return live(method, params, ctx);
    const run = commands.run(sessionId, (slot) =>
      live(
        method,
        params,
        Object.create(ctx, {
          assertCurrent: {
            value() {
              ctx.assertCurrent();
              slot.assertCurrent();
            },
          },
          progress: { value: { pendingStop: slot.pendingStop, handedOff: slot.release, accepted() {} } },
        }) as HostRequestContext,
      ),
    );
    return run.catch((error) => {
      if (!(error instanceof SessionCommandStopped)) throw error;
      return { ok: false, reason: "aborted_streaming", text: "" };
    });
  };
  return new Map<string, DesktopHostMethod>(
    externalRendererMethods.map((method) => [
      method,
      {
        admission:
          method === "external/start" || method === "external/stop"
            ? "external-lifecycle"
            : method === "external/interrupt"
              ? "control"
              : true,
        sessionId(params) {
          if (!isDesktopSessionId(params?.sessionId))
            throw new InvalidParams("A valid sessionId is required");
          return params.sessionId;
        },
        async run(ctx, params) {
          ctx.assertCurrent();
          if (method === "external/interrupt" && ctx.historical) {
            if (!(await visible(params!.sessionId as string))) throw new HostRevokedError();
            ctx.assertCurrent();
          }
          return method === "external/start"
            ? start(
                {
                  id: "external:" + randomUUID(),
                  identity: ctx.identity,
                  method,
                  params: params!,
                  ...(ctx.progress?.draftToken && { draftToken: ctx.progress.draftToken }),
                  ...(ctx.sessionProtocol === 3 && { sessionProtocol: 3 as const }),
                },
                ctx.assertCurrent,
              )
            : inOrder(method, params!, ctx);
        },
      },
    ]),
  );
}
