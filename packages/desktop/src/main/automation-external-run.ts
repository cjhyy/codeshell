import { createHash } from "node:crypto";
import type { CronJob, CronRunResult } from "@cjhyy/code-shell-core/internal";
import { planAutomationNewSession } from "../shared/automation-dispatch.js";
import type { AutomationProfileView } from "../shared/automation-target.js";
import { automationOccurrenceId, type AutomationExternalResume } from "./automation-resume-turn.js";
import { refuseAutomationTarget } from "./automation-target-run.js";

/** What the task list needs to attribute the new Session to its task. */
export interface AutomationExternalSessionMeta {
  sessionId: string;
  cwd: string;
  title: string;
  prompt: string;
  cronJobId: string;
  clientMessageId: string;
}

/** One Session id per scheduled occurrence, so a replay lands in the same Session. */
export function automationExternalSessionId(occurrenceId: string): string {
  return `automation-${createHash("sha256").update(occurrenceId).digest("hex").slice(0, 32)}`;
}

/**
 * A new-Session task whose target is an external runtime. The decision is made
 * again here, right before the start, from the current digital human and the
 * runtimes the product currently permits; the turn then goes through the
 * external Session's formal start entry held to read-only. Nothing falls back
 * to the native Engine.
 */
export function createAutomationExternalRun(deps: {
  external: () => AutomationExternalResume | undefined;
  readProfile: (name: string) => AutomationProfileView | undefined;
  approvedRuntimes: () => readonly string[];
  /** The task's authorized project directory, or null when it no longer resolves. */
  resolveWorkspace: (job: CronJob) => Promise<{ cwd: string } | null>;
  announce: (meta: AutomationExternalSessionMeta) => void;
}) {
  return async (job: CronJob, signal?: AbortSignal): Promise<CronRunResult> => {
    const plan = planAutomationNewSession(
      job,
      deps.readProfile,
      undefined,
      deps.approvedRuntimes(),
    );
    if (plan.kind === "blocked") refuseAutomationTarget(plan.reason);
    if (plan.kind !== "external")
      throw new Error("Only an external target starts a new Session in Main");
    const workspace = await deps.resolveWorkspace(job);
    if (!workspace)
      return { text: "", reason: "workspace-unresolved", stop: { reason: "workspace-unresolved" } };
    const external = deps.external();
    if (!external)
      refuseAutomationTarget("外部运行时尚未就绪；任务没有启动，也不会改用 CodeShell。");
    signal?.throwIfAborted();
    const clientMessageId = automationOccurrenceId(job);
    const sessionId = automationExternalSessionId(clientMessageId);
    const outcome = await external.runAutomation({
      sessionId,
      text: job.prompt,
      clientMessageId,
      modelKey: plan.modelKey,
      ...(signal ? { signal } : {}),
      // Attribute the Session to its task only once the runtime accepted the turn.
      onAccepted: () =>
        deps.announce({
          sessionId,
          cwd: workspace.cwd,
          title: `${job.name?.trim() || job.id} ${new Date().toLocaleDateString()}`,
          prompt: job.prompt,
          cronJobId: job.id,
          clientMessageId,
        }),
      newSession: {
        cwd: workspace.cwd,
        ...(plan.profileName ? { profileName: plan.profileName } : {}),
      },
    });
    if (outcome.ok) return { text: outcome.message ?? "", reason: "completed" };
    throw new Error(
      `${outcome.message ?? "外部对话这一轮没有完成。"}${outcome.uncertain ? "（结果未确认，不会自动重发。）" : ""}`,
    );
  };
}
