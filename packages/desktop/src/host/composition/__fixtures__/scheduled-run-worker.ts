import { workerData } from "node:worker_threads";
import { PrivateHostPeer, nodePrivatePort } from "../../native-peer.js";
import type { CronJob } from "@cjhyy/code-shell-core/internal";

const peer = new PrivateHostPeer(nodePrivatePort(workerData.port), async (_method, input) => {
  const job = input as CronJob;
  const sessionId = "session-" + job.id;
  const runId = "run-" + job.id;
  const publish = (event: unknown) => peer.notify("output", { sessionId, event });
  peer.notify("session", {
    cronJobId: job.id,
    sessionId,
    cwd: "/fixture",
    title: job.id,
    prompt: job.prompt,
  });
  publish({ type: "session_started", sessionId, runId });
  if (job.prompt === "hold") return new Promise(() => {});
  if (job.prompt === "crash") throw new Error("synthetic worker failure");
  publish({ type: "text_delta", text: "scheduled" });
  const browser = await peer.call("browser/action", { action: "snapshot" });
  publish({ type: "run_result" });
  // Engine disposal may settle an already-open ledger after publishing the result.
  const settled = await peer.call("operation", {
    sessionId,
    runId,
    method: "sealForFinalization",
    args: [],
  });
  return { text: JSON.stringify({ browser, settled }), reason: "done" };
});
