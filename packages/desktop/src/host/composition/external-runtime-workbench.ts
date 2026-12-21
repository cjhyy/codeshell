import { randomUUID } from "node:crypto";
import { isDesktopSessionId } from "../../shared/disk-session-query.js";
import {
  externalRendererMethods,
  type ExternalRendererMethod,
} from "../../shared/external-runtime-rpc.js";
import { InvalidParams, type DesktopHostMethod } from "../../main/desktop-host/server.js";
import type { HostRequestContext } from "../../main/desktop-host/authority.js";
import type { ExternalWorkbenchRequest } from "../../main/desktop-host/ingress-wire.js";

export function externalRuntimeWorkbench(
  start: (request: ExternalWorkbenchRequest, current: () => void) => Promise<unknown>,
  live: (
    method: Exclude<ExternalRendererMethod, "external/start">,
    params: Record<string, unknown>,
    ctx: HostRequestContext,
  ) => Promise<unknown>,
) {
  return new Map<string, DesktopHostMethod>(
    externalRendererMethods.map((method) => [
      method,
      {
        admission:
          method === "external/start" || method === "external/stop" ? "external-lifecycle" : true,
        sessionId(params) {
          if (!isDesktopSessionId(params?.sessionId))
            throw new InvalidParams("A valid sessionId is required");
          return params.sessionId;
        },
        run(ctx, params) {
          ctx.assertCurrent();
          return method === "external/start"
            ? start(
                {
                  id: "external:" + randomUUID(),
                  identity: ctx.identity,
                  method,
                  params: params!,
                  ...(ctx.sessionProtocol === 3 && { sessionProtocol: 3 as const }),
                },
                ctx.assertCurrent,
              )
            : live(method, params!, ctx);
        },
      },
    ]),
  );
}
