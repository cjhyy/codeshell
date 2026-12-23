import { realpath } from "node:fs/promises";
import { bindQuickChatAttachments } from "@cjhyy/code-shell-server/storage";
import { attachmentOperations } from "../../host/composition/attachments.js";
import { HostRevokedError } from "./authority.js";
import type { DesktopHostServer } from "./server.js";
import type { sessionV2Methods } from "./session-v2-methods.js";

export function workbenchAttachments(
  server: () => Pick<DesktopHostServer, "captureOperation">,
  sessions: Pick<ReturnType<typeof sessionV2Methods>, "withQuickChatAccess">,
) {
  return attachmentOperations(async ({ caller, sessionId, cwd }, grant, write) => {
    if (!caller) throw new HostRevokedError();
    const guard = server().captureOperation(caller, sessionId);
    try {
      return await sessions.withQuickChatAccess(guard, sessionId, async (workspace, current) => {
        const root = await realpath(workspace);
        if ((await realpath(cwd)) !== root) throw new HostRevokedError();
        grant.assertCurrent();
        current();
        await bindQuickChatAttachments(sessionId, root);
        grant.assertCurrent();
        current();
        return write(root, current);
      });
    } finally {
      guard.release?.();
    }
  });
}
