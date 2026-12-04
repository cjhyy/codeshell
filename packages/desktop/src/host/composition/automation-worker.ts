import { workerData, type MessagePort } from "node:worker_threads";
import { resolveWritePolicy, type CronJob } from "@cjhyy/code-shell-core/internal";
import { buildDesktopAutomationRunner } from "../../main/automation-host.js";
import { browserActionBridge } from "../../shared/browser-action-bridge.js";
import { CronPeer, nodeCronPort } from "../automation/peer.js";
import type { OperationCap } from "./run-operations.js";

const port = workerData.port as MessagePort;
let admitted = false;
const host = new CronPeer(nodeCronPort(port), (method, input, signal) => {
  if (method !== "execute" || admitted) throw new Error("Expected one standalone automation");
  admitted = true;
  const job = input as CronJob;
  if (job.resumeSessionId) throw new Error("A continuation requires its active session");
  let needsHuman = false;
  const runner = buildDesktopAutomationRunner(
    (sessionId, event) => host.notify("output", { sessionId, event }),
    (meta) => host.notify("session", meta),
    {
      acquire: async ({ ownerId, profileId, visibility }) => ({
        ownerId,
        profileId,
        visibility,
        backendKind: "in-app",
        canReveal: false,
        bridge: browserActionBridge(async <T>(request): Promise<T> => {
          signal.throwIfAborted();
          if (needsHuman) throw new Error("Automation blocked awaiting human input");
          const reply = await host.call<T>("browser/action", request, signal);
          if (reply && typeof reply === "object") {
            const state = reply as { code?: string; needsHuman?: string };
            needsHuman = !!state.needsHuman || state.code === "NEEDS_HUMAN";
          }
          return reply;
        }),
        show: async () => {
          throw new Error("Automation requires human input");
        },
        hide: () => {},
        release: () => {},
      }),
    },
    undefined,
    {
      open: (_id, _run, current) => ({
        close: () => {},
        run: (request) => {
          if (!current()) throw new Error("Automation operation Run unavailable");
          return host.call<Awaited<ReturnType<OperationCap["run"]>>>("operation", request, signal);
        },
      }),
    },
    () =>
      (id, scope = "full", approval) =>
        host.call("browser/credential", { id, scope, approval }, signal),
  );
  return runner({
    job,
    prompt: job.prompt,
    ...resolveWritePolicy(job.permissionLevel),
    signal,
  }).then((result) =>
    needsHuman
      ? { text: "Automation blocked awaiting human input", reason: "needs-human" }
      : result,
  );
});
