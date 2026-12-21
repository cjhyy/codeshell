import { backgroundShellManager } from "../runtime/background-shell.js";
import { observeBackgroundWorkChange } from "../runtime/background-work-lifecycle.js";
import {
  backgroundJobRegistry,
  type BackgroundJobEntry,
} from "../tool-system/builtin/background-jobs.js";

/** Private, observational worker notifications. Never forward command text,
 * job descriptions, free-form progress, process metadata or tool results. */
export function observeSessionBackground(send: (value: Record<string, unknown>) => void) {
  const report = (entry: BackgroundJobEntry) => {
    const { sessionId, jobId: workId, progress, status } = entry;
    send({
      sessionId,
      workId,
      active: status === "running" || status === "cancelling",
      ...(progress && {
        phase: progress.phase,
        waitingApproval: progress.awaitingApprovalSince !== undefined,
        permissionDenials: progress.permissionDenials,
        sandboxBlocked: progress.sandboxBlocked,
      }),
    });
  };
  const progress = backgroundJobRegistry.observeProgress(report);
  const lifecycle = observeBackgroundWorkChange(({ kind, sessionId, workId, startedAt }) => {
    if (kind === "job") {
      const job = backgroundJobRegistry.get(workId);
      if (job?.sessionId === sessionId && job.startedAt === startedAt) report(job);
    } else {
      const shell = backgroundShellManager.get(workId);
      if (shell?.sessionId === sessionId && shell.startedAt === startedAt)
        send({
          sessionId,
          workId,
          active: shell.status === "starting" || shell.status === "running",
          phase: shell.status,
        });
    }
  });
  return () => {
    lifecycle();
    progress();
  };
}
