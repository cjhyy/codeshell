import { TeamWorkOrders, type WorkOrderAnswer } from "@cjhyy/code-shell-host/session-v2";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";

/** The team record lives with the directory in the storage worker, which runs
 * these commands in order with every registration and deletion. */
export function desktopTeamWorkOrders(storage: Promise<Pick<StateStorage, "request">>) {
  const orders = new TeamWorkOrders({
    run: async (command) =>
      (await (await storage).request<WorkOrderAnswer>("session-v2/workOrder", command)) ??
      undefined,
    onError: (error) => console.warn("[Desktop Host] Team record", error),
  });
  return {
    orders,
    /** Main relays the worker's loopback here and decides nothing itself. */
    operations: {
      "session/workOrder": ({ sessionId, request }: { sessionId: string; request: unknown }) =>
        orders.decide(sessionId, request),
      "session/teamWake": ({ sessionId, args }: { sessionId: string; args: unknown }) =>
        orders.wake(sessionId, args),
    },
  };
}
