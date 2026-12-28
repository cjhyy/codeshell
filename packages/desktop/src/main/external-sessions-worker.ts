import { parentPort } from "node:worker_threads";
import { registerProjectSettingsTrust } from "@cjhyy/code-shell-host/project-trust";
import { externalSessions } from "../host/composition/cc-room-history.js";
import type { CliList } from "../shared/cc-room-reads.js";
import type { ActivityHistoryWorkerReply } from "./activity-history-worker-client.js";

// Git may only run a repository's own programs in a project the user trusts.
registerProjectSettingsTrust();

// A listing can synchronously parse an entire CLI history. Keep this worker
// read-only so closing the Host can interrupt a scan without draining it.
const port = parentPort;
if (!port) throw new Error("external session listing requires a worker thread");
type Request = { id: number; method: string; input: CliList };
let tail = Promise.resolve();
port.on("message", (request: Request) => {
  // Keep at most one asynchronous directory traversal in flight.
  tail = tail.then(() => list(request));
});
const list = async ({ id, method, input }: Request) => {
  try {
    if (method !== "externalSessions") throw new Error("Unknown external session operation");
    const value = await externalSessions(input);
    port.postMessage({ id, value } satisfies ActivityHistoryWorkerReply);
  } catch (error) {
    port.postMessage({
      id,
      error: error instanceof Error ? error.message : String(error),
    } satisfies ActivityHistoryWorkerReply);
  }
};
port.postMessage({ type: "ready" });
