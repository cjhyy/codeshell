import {
  TeamWorkOrders,
  type DirectoryChanged,
  type WorkOrderApplied,
} from "@cjhyy/code-shell-host/session-v2";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";

/** The team record lives with the directory in the storage worker, which runs
 * these commands in order with every registration and deletion. */
export function desktopTeamWorkOrders(
  storage: Promise<Pick<StateStorage, "request">>,
  directory: { follow(changed: DirectoryChanged[]): Promise<void> },
) {
  const onError = (error: unknown) => console.warn("[Desktop Host] Team record", error);
  const orders = new TeamWorkOrders({
    run: async (command) => {
      const applied = await (
        await storage
      ).request<WorkOrderApplied>("session-v2/workOrder", command);
      if (applied) void directory.follow(applied.changed).catch(onError);
      return applied?.answer ?? undefined;
    },
    onError,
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
