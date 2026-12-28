import type { ShellBusinessOperations } from "../../shared/shell-business-contracts.js";
import type { BusinessGrant } from "../../host/composition/business-calls.js";
import type { SessionReadAuthority, sessionV2Methods } from "./session-v2-methods.js";
import { HostRevokedError } from "./authority.js";

type Binding = ShellBusinessOperations["mobile/dropSessionView"]["input"];
type Entry = Binding & { parentId: string; controller: AbortController };

/** Bind request/response and live subscriptions to the same private view.
 * A business call's grant ends with that one RPC, the selection outlives it. */
export function mobileSessionViews(
  sessions: Pick<ReturnType<typeof sessionV2Methods>, "mobileRead">,
  authority: (deviceId: string, current: () => void) => SessionReadAuthority,
) {
  const connections = new Map<string, Entry>();
  function access(deviceId: string, viewerId: string, key?: string) {
    const entry = connections.get(viewerId);
    if (!entry || entry.deviceId !== deviceId || (key !== undefined && entry.key !== key)) return;
    return {
      connection: entry.controller.signal,
      writable: (id: string) => !entry.controller.signal.aborted && id === entry.parentId,
    };
  }
  return {
    access,
    operations: {
      async "mobile/dropSessionView"({ deviceId, viewerId, key }: Binding, grant: BusinessGrant) {
        grant.assertCurrent();
        const entry = connections.get(viewerId);
        if (!entry || entry.deviceId !== deviceId || entry.key !== key) return;
        connections.delete(viewerId);
        entry.controller.abort();
      },
      "mobile/sessionV2Read"(
        input: ShellBusinessOperations["mobile/sessionV2Read"]["input"],
        grant: BusinessGrant,
      ) {
        const {
          deviceId,
          method,
          params,
          draft,
          sessionVersion,
          viewerId,
          push,
          sessionPush,
          view,
        } = input;
        grant.assertCurrent();
        let accessView: ReturnType<typeof access>;
        if (viewerId && method === "session-v2/sessions/queue" && !view) {
          const existing = access(deviceId, viewerId);
          const id = (params as { sessionId?: string })?.sessionId;
          if (id && existing?.writable(id)) accessView = existing;
        }
        if (view) {
          if (!viewerId || sessionVersion !== 3) throw new HostRevokedError();
          if ((method === "session-v2/sessions/resolveWriter" ||
               method === "session-v2/sessions/openQuickChat" || method === "session-v2/sessions/queue") &&
              !connections.has(viewerId)) {
            connections.set(viewerId, {
              ...view,
              deviceId,
              viewerId,
              controller: new AbortController(),
            });
          }
          accessView = access(deviceId, viewerId, view.key);
          if (!accessView?.writable(view.parentId)) throw new HostRevokedError();
        }
        return sessions.mobileRead(
          method,
          params,
          {
            ...authority(deviceId, grant.assertCurrent),
            ...(viewerId && { key: viewerId }),
            ...accessView,
            version: sessionVersion,
            push,
            sessionPush,
            permit: grant.permit,
          },
          draft,
        );
      },
    },
  };
}
