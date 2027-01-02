import type { SessionLiveSource } from "@cjhyy/code-shell-host/session-v2";
import type { SessionIndex } from "../session-index.js";
import type { createHubSessionInput } from "./hub-session-input.js";

type Directory = Pick<
  ReturnType<typeof createHubSessionInput>,
  "registerMember" | "directoryChanged"
>;

/** Directory notices are private worker traffic. Consume the method even
 * when malformed, when no Hub is attached or when registration is refused. */
export function consumeWorkerDirectoryFrame(
  message: { method?: string; id?: unknown; jsonrpc?: unknown; params?: unknown } | undefined,
  directory?: Directory,
  live?: Pick<SessionLiveSource, "invalidate">,
  index?: Pick<SessionIndex, "changed">,
): boolean {
  if (
    message?.method !== "host/teamSessionCreated" &&
    message?.method !== "host/sessionIndexChanged"
  )
    return false;
  if (message.id !== undefined || message.jsonrpc !== "2.0") return true;
  if (message.method === "host/teamSessionCreated") {
    directory?.registerMember(message.params);
    return true;
  }

  const ids = (message.params as { ids?: unknown } | undefined)?.ids;
  if (!Array.isArray(ids) || ids.length > 512) return true;
  const valid: string[] = [];
  for (const id of ids) {
    if (
      typeof id === "string" &&
      /^[A-Za-z0-9_.-]{1,128}$/.test(id) &&
      id !== "." &&
      !id.includes("..")
    ) {
      live?.invalidate(id);
      void index?.changed(id).catch(() => {});
      valid.push(id);
    }
  }
  directory?.directoryChanged(valid);
  return true;
}
