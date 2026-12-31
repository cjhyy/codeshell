import { nativeHostRunFields, type AdmitRun } from "./run-admission-client.js";
import { ErrorCodes } from "@cjhyy/code-shell-core";
import type { CronJob, CronRunResult } from "@cjhyy/code-shell-core/internal";
import type { WorkerFrameMeta } from "@cjhyy/code-shell-server/worker";
import { AUTOMATION_ARCHIVED_SESSION_REASON } from "./automation-authority.js";
import type { AutomationResumePlan } from "../shared/automation-dispatch.js";
import { refuseAutomationTarget } from "./automation-target-run.js";

type WorkerOutcome = { ok: true; result: unknown } | { ok: false; message: string; code?: number };

/** The part of AgentBridge a resume turn needs. */
export interface AutomationResumeBridge {
  requestWorker(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    options: {
      settleOnExit?: boolean;
      failFast?: boolean;
      waitForRunCompletion?: boolean;
      meta: WorkerFrameMeta;
    },
  ): Promise<WorkerOutcome>;
}

/** The part of the external host submission a scheduled read-only turn uses. */
export interface AutomationExternalResume {
  runAutomation(
    input: import("@cjhyy/code-shell-capability-coding/external-runtimes/host").AutomationSubmission,
  ): Promise<{ ok: boolean; message?: string; uncertain?: true; receipt?: unknown }>;
}

/** One stable identity per scheduled occurrence: a replay is recognised, a new trigger is not. */
export function automationOccurrenceId(job: Pick<CronJob, "id" | "createdAt" | "runCount">) {
  return `automation:${job.id}:${job.createdAt}:${job.runCount}`;
}

/**
 * Admission budget only: once the worker announces agent/runAccepted the request
 * waits for the real turn result (or worker exit), however long the turn takes.
 */
export const AUTOMATION_RESUME_ADMISSION_TIMEOUT_MS = 120_000;

const RESUME_META: WorkerFrameMeta = { origin: "host", producer: "automation-resume" };

/**
 * "Continue this conversation" jobs (job.resumeSessionId) don't run a headless
 * Engine — they feed their authorized prompt into the LIVE session as a Host
 * turn. This scheduled input must not lift an earlier user Stop's suppression
 * of automatic background wakeups. agent/run with an existing
 * sessionId makes the worker resume it from disk if it isn't already live
 * (engine.ts: exists()→resume). The run then inherits that session's own cwd /
 * permission mode / tools / background-completion wakeup.
 *
 * The returned promise settles only when the turn itself settles, so the
 * scheduler's same-job re-entrancy guard covers the whole turn. A worker
 * rejection or a lost/unconfirmed run throws, so the lifecycle reports a
 * failure rather than a completion.
 */
export function createAutomationResumeTurn(deps: {
  admitRun?: AdmitRun;
  bridge: () => AutomationResumeBridge | null | undefined;
  notifyMissingTarget: (job: CronJob | undefined) => Promise<void>;
  /**
   * Re-check a task's digital human / model against the Session right before
   * admission. Without it, a task that names a target is refused (fail closed).
   */
  resumeTarget?: (job: CronJob) => AutomationResumePlan | Promise<AutomationResumePlan>;
  /** The external Session's formal start entry; absent = targeted external resumes are refused. */
  external?: AutomationExternalResume;
  admissionTimeoutMs?: number;
}) {
  return async (
    sessionId: string,
    prompt: string,
    signal?: AbortSignal,
    job?: CronJob,
  ): Promise<CronRunResult> => {
    const bridge = deps.bridge();
    if (!bridge) throw new Error("agent bridge is not ready");
    signal?.throwIfAborted();
    const hasTarget = Boolean(job?.workspaceProfile || job?.modelKey);
    const plan: AutomationResumePlan =
      job && deps.resumeTarget
        ? await deps.resumeTarget(job)
        : hasTarget
          ? {
              kind: "blocked",
              code: "AUTOMATION_RESUME_CONFLICT",
              reason: "这个宿主无法核对续接对话的数字人/模型，任务没有启动。",
            }
          : { kind: "legacy" };
    if (plan.kind === "blocked") refuseAutomationTarget(plan.reason);
    signal?.throwIfAborted();
    if (plan.kind === "external") {
      if (!deps.external || !job)
        refuseAutomationTarget(
          "这个宿主没有外部对话的正式发送入口；任务没有启动，也不会改用 CodeShell。",
        );
      const outcome = await deps.external.runAutomation({
        sessionId,
        text: prompt,
        clientMessageId: automationOccurrenceId(job),
        modelKey: plan.modelKey,
        ...(signal ? { signal } : {}),
      });
      if (outcome.ok) return { text: outcome.message ?? "", reason: "completed" };
      throw new Error(
        `${outcome.message ?? "外部对话这一轮没有完成。"}${outcome.uncertain ? "（结果未确认，不会自动重发。）" : ""}`,
      );
    }
    // requireExisting: if the user deleted the target conversation, the worker
    // returns SessionNotFound instead of running the prompt against a blank
    // session. We turn that into a `stop` so the scheduler auto-disables this
    // recurring job (and the host notifies the user) rather than silently
    // re-firing into nothing every tick.
    const settings = await deps.admitRun?.({ sessionId, version: 3, requested: {} });
    const fields = settings && nativeHostRunFields(settings.admission, job?.modelKey ?? undefined);
    await settings?.assertCurrent();
    signal?.throwIfAborted();
    const clientMessageId = job && automationOccurrenceId(job);
    const run = bridge.requestWorker(
      "agent/run",
      {
        ...fields,
        task: prompt,
        sessionId,
        requireExisting: true,
        requireUnarchived: true,
        trigger: "host_message",
        ...(clientMessageId && { clientMessageId }),
        // Narrow-only: the Session's own grants cannot lift the task's tier.
        ...(plan.kind === "bound" && plan.permissionCeiling
          ? { permissionCeiling: plan.permissionCeiling }
          : {}),
        // The scheduler declares completion when this turn returns.
        allowBackgroundShells: false,
        ...(job?.projectId ? { projectId: job.projectId } : {}),
        ...(job?.rootId ? { rootId: job.rootId } : {}),
      },
      deps.admissionTimeoutMs ?? AUTOMATION_RESUME_ADMISSION_TIMEOUT_MS,
      { settleOnExit: true, failFast: true, waitForRunCompletion: true, meta: RESUME_META },
    );
    // Cancelling the scheduler run cancels the turn it injected; the request
    // still settles from the worker's own (aborted) result.
    const cancel = () => {
      if (!clientMessageId) return;
      void bridge.requestWorker("agent/cancel", { sessionId, expectedClientMessageId: clientMessageId, withdrawInput: true }, 15_000, {
        settleOnExit: true,
        failFast: true,
        meta: RESUME_META,
      });
    };
    signal?.addEventListener("abort", cancel, { once: true });
    let res: WorkerOutcome;
    try {
      res = await run;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
    if (res.ok) {
      const r = res.result as { text?: string; reason?: string } | undefined;
      return { text: r?.text ?? "", reason: r?.reason ?? "done" };
    }
    if (res.code === ErrorCodes.SessionArchived) {
      return {
        text: "",
        reason: "resume-target-archived",
        stop: { reason: AUTOMATION_ARCHIVED_SESSION_REASON },
      };
    }
    if (res.code === ErrorCodes.SessionNotFound) {
      // A missing bound conversation is rare and consequential, so notify even while focused.
      await deps.notifyMissingTarget(job);
      return {
        text: "",
        reason: "resume-target-missing",
        stop: { reason: "续接的对话已被删除,已停止该定时任务" },
      };
    }
    throw new Error(res.message);
  };
}
