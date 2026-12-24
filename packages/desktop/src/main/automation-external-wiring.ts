import { resolveExternalRuntimeStartWorkspace } from "./external-runtime-start-workspace.js";
import { createExternalRuntimeHostSubmission } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { createAutomationExternalRun } from "./automation-external-run.js";
import {
  resolveDesktopAutomationWorkspace,
  type AutomationSessionMeta,
} from "./automation-host.js";
import { approvedAutomationRuntimes, readAutomationProfileView } from "./automation-target-run.js";
import { resolveNoRepoCwd } from "@cjhyy/code-shell-core/internal";

/**
 * Main's composition for scheduled tasks on external runtimes: one ownerless
 * host submission (the external Session's formal start entry) shared by the
 * resume and new-Session paths.
 */
export function createDesktopAutomationExternal(deps: {
  admitRun: import("./run-admission-client.js").AdmitRun;
  control: Parameters<typeof createExternalRuntimeHostSubmission>[0]["control"];
  mirror: Parameters<typeof createExternalRuntimeHostSubmission>[0]["mirror"];
  initialContext: (sessionId: string) => Promise<string | undefined>;
  announce: (meta: AutomationSessionMeta) => void;
}) {
  const external = createExternalRuntimeHostSubmission({
    admitRun: deps.admitRun,
    control: deps.control,
    mirror: deps.mirror,
    // Unattended: no window owns the turn, so nothing can prompt.
    ownerWindow: () => undefined,
    initialContext: deps.initialContext,
    resolveStartWorkspace: resolveExternalRuntimeStartWorkspace,
  });
  const runNew = createAutomationExternalRun({
    external: () => external,
    readProfile: readAutomationProfileView,
    approvedRuntimes: () => approvedAutomationRuntimes(resolveNoRepoCwd()),
    resolveWorkspace: (job) => resolveDesktopAutomationWorkspace(job),
    announce: deps.announce,
  });
  return { external, runNew };
}
