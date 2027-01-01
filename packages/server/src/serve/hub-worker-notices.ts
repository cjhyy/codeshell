import { WORK_ORDER_NOTIFICATION } from "@cjhyy/code-shell-core/session-v2";
import type { SessionLiveSource, TeamWorkOrders } from "@cjhyy/code-shell-host/session-v2";

/** A Hub has one interactive worker at a time. */
export const HUB_WORKER = "hub";

/**
 * Private worker frames. They never enter any client stream, including when
 * they are malformed. False for any other message.
 */
export function hubWorkerNotice(
  message:
    | { jsonrpc?: unknown; id?: unknown; method?: string; params?: unknown }
    | null
    | undefined,
  host: {
    live?: Pick<SessionLiveSource, "updateSubagents" | "background" | "invalidate">;
    inputs?: {
      teams: Pick<TeamWorkOrders, "observe">;
      registerMember(params: unknown): unknown;
      directoryChanged(ids: string[]): void;
    };
    index?: { changed(sessionId: string): Promise<unknown> };
  },
): boolean {
  const notice = message?.id === undefined;
  switch (message?.method) {
    case "host/sessionSubagents":
      if (notice) host.live?.updateSubagents(message.params);
      return notice;
    case "host/sessionBackground":
      if (notice) host.live?.background(message.params);
      return notice;
    case WORK_ORDER_NOTIFICATION:
      if (notice) void host.inputs?.teams.observe(HUB_WORKER, message.params);
      return true;
    case "host/teamSessionCreated":
      if (notice && message.jsonrpc === "2.0") host.inputs?.registerMember(message.params);
      return true;
    case "host/sessionIndexChanged": {
      const ids = (message.params as { ids?: unknown } | undefined)?.ids;
      if (message.jsonrpc !== "2.0" || !notice || !Array.isArray(ids) || ids.length > 512)
        return true;
      const valid = ids.filter(
        (id): id is string =>
          typeof id === "string" &&
          /^[A-Za-z0-9_.-]{1,128}$/.test(id) &&
          id !== "." &&
          !id.includes(".."),
      );
      for (const id of valid) {
        host.live?.invalidate(id);
        void host.index?.changed(id).catch(() => {});
      }
      host.inputs?.directoryChanged(valid);
      return true;
    }
    default:
      return false;
  }
}
