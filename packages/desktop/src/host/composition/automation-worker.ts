import { AutomationHandoff } from "./automation-handoff.js";
import { workerData, type MessagePort } from "node:worker_threads";
import {
  browserActionBridge,
  resolveWritePolicy,
  type CronJob,
} from "@cjhyy/code-shell-core/internal";
import { buildDesktopAutomationRunner } from "../../main/automation-host.js";
import { registerProjectSettingsTrust } from "@cjhyy/code-shell-host/project-trust";
import { CronPeer, nodeCronPort } from "../automation/peer.js";
import type { OperationCap } from "./run-operations.js";
import { skipCurrentDirectoryForPrograms } from "@cjhyy/code-shell-core/internal/programs";

skipCurrentDirectoryForPrograms();
registerProjectSettingsTrust();
const port = workerData.port as MessagePort;
let admitted = false;
const host = new CronPeer(nodeCronPort(port), (method, input, signal) => {
  if (method !== "execute" || admitted) throw new Error("Expected one standalone automation");
  admitted = true;
  const job = input as CronJob;
  if (job.resumeSessionId) throw new Error("A continuation requires its active session");
  const handoff = new AutomationHandoff();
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
        // The scheduler holds its Engine at the next model boundary.
        bridge: browserActionBridge(
          async <T>(request, callSignal): Promise<T> => {
            signal.throwIfAborted();
            if (handoff.blockedWithoutCard)
              throw new Error("Automation blocked awaiting human input");
            const reply = await host.call<T>(
              "browser/action",
              request,
              callSignal ? AbortSignal.any([signal, callSignal]) : signal,
            );
            handoff.observe(reply);
            return reply;
          },
          undefined,
          { schedulerOwnsHandoff: true },
        ),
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
    (publish, runSignal) => {
      const active = runSignal ? AbortSignal.any([signal, runSignal]) : signal;
      return handoff.pending(
        (takeoverId) =>
          host.call(
            "browser/action",
            { action: "takeoverStatus", takeoverId, timeoutMs: 8_000 },
            active,
          ),
        publish,
        active,
      );
    },
    workerData.creationId,
    (input) => host.call("session/admit", input, signal),
  );
  return runner({
    job,
    prompt: job.prompt,
    ...resolveWritePolicy(job.permissionLevel),
    signal,
  }).then((result) =>
    handoff.blockedWithoutCard
      ? { text: "Automation blocked awaiting human input", reason: "needs-human" }
      : result,
  );
});
