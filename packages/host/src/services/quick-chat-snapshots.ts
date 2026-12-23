import { Worker } from "node:worker_threads";
import type { NativeQuickChatSnapshot } from "./native-quick-chat.js";
import type { QuickChatRuntime } from "./session-quick-chat-service.js";

/** Snapshotting reads and replays a potentially large transcript. Keep that
 * work off both the Host event loop and the serial storage command queue.
 * Await exit, even on error, before allowing deletion of a partial fork. */
export function quickChatSnapshots(
  url: URL,
  sessionsRoot: string,
  registration: { quickChatFork(sessionId: string, proofId: string): Promise<unknown> },
): QuickChatRuntime["create"] {
  return async (access, { sessionId, proofId, parent }) => {
    const workerData: NativeQuickChatSnapshot = {
      sessionsRoot,
      sessionId,
      proofId,
      access: {
        sessionId: access.sessionId,
        cwd: access.cwd,
        projectId: access.projectId,
        rootId: access.rootId,
      },
      parent: { draft: parent.draft, incarnation: parent.incarnation },
    };
    await new Promise<void>((resolve, reject) => {
      const worker = new Worker(url, { workerData });
      let created = false;
      let failure: Error | undefined;
      worker.once("message", (status) => {
        created = status === "created";
      });
      worker.on("error", (error) => {
        failure = error;
      });
      worker.once("exit", (code) => {
        if (failure || code !== 0 || !created)
          reject(failure ?? Error("Quick Chat snapshot failed"));
        else resolve();
      });
    });
    await registration.quickChatFork(sessionId, proofId);
  };
}
