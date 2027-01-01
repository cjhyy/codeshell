import { WORK_ORDER_NOTIFICATION } from "@cjhyy/code-shell-core/session-v2";
import type { SessionLiveSource, TeamWorkOrders } from "@cjhyy/code-shell-host/session-v2";
import { consumeWorkerDirectoryFrame, type WorkerDirectory } from "./worker-directory-frame.js";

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
    } & WorkerDirectory;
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
    default:
      return consumeWorkerDirectoryFrame(message, host.inputs, host.live, host.index);
  }
}
