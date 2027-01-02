import { randomUUID } from "node:crypto";
import { ErrorCodes } from "@cjhyy/code-shell-core";
import type { CronJob, CronRunResult } from "@cjhyy/code-shell-core/internal";
import type { WorkerFrameMeta } from "@cjhyy/code-shell-server/worker";
import { AUTOMATION_ARCHIVED_SESSION_REASON } from "./automation-authority.js";
import type { AutomationResumePlan } from "../shared/automation-dispatch.js";
import type { HostInputOutcome, HostSessionInput } from "./desktop-host/bound-session-inputs.js";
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

/** The Host's queue of the Session, as a scheduled prompt uses it. */
export interface AutomationHostInputs {
  run(input: HostSessionInput): Promise<HostInputOutcome>;
  /** False: it is no longer waiting. */
  withdraw(input: { sessionId: string; clientMessageId: string }): Promise<boolean>;
  archived(sessionId: string): Promise<boolean>;
}

/** One stable identity per scheduled occurrence: a replay is recognised, a new trigger is not. */
export function automationOccurrenceId(job: Pick<CronJob, "id" | "createdAt" | "runCount">) {
  return `automation:${job.id}:${job.createdAt}:${job.runCount}`;
}

const RESUME_META: WorkerFrameMeta = { origin: "host", producer: "automation-resume" };
const ARCHIVED: CronRunResult = {
  text: "",
  reason: "resume-target-archived",
  stop: { reason: AUTOMATION_ARCHIVED_SESSION_REASON },
};

/**
 * "Continue this conversation" jobs (job.resumeSessionId) don't run a headless
 * Engine — they feed their authorized prompt into the LIVE session as a Host
 * turn, with that session's own cwd / permission mode / tools. This scheduled
 * input must not lift an earlier user Stop's suppression of automatic
 * background wakeups.
 *
 * The returned promise settles only when the turn itself settles, so the
 * scheduler's same-job re-entrancy guard covers the whole turn. A worker
 * rejection or a lost/unconfirmed run throws, so the lifecycle reports a
 * failure rather than a completion.
 */
export function createAutomationResumeTurn(deps: {
  bridge: () => AutomationResumeBridge | null | undefined;
  notifyMissingTarget: (job: CronJob | undefined) => Promise<void>;
  /**
   * Re-check a task's digital human / model against the Session right before
   * admission. Without it, a task that names a target is refused (fail closed).
   */
  resumeTarget?: (job: CronJob) => AutomationResumePlan | Promise<AutomationResumePlan>;
  /** The external Session's formal start entry; absent = targeted external resumes are refused. */
  external?: AutomationExternalResume;
  host: AutomationHostInputs;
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
    // The Host keeps the prompt in the Session's queue: behind messages people
    // already sent, and never lost when a person stops the turn before it. It
    // settles when the prompt's own turn ends.
    const clientMessageId = job ? automationOccurrenceId(job) : `automation:${randomUUID()}`;
    const run = deps.host.run({
      source: "automation",
      sessionId,
      text: prompt,
      clientMessageId,
      // Narrow-only: the Session's own grants cannot lift the task's tier.
      ...(plan.kind === "bound" &&
        plan.permissionCeiling && { permissionCeiling: plan.permissionCeiling }),
      ...(job?.modelKey && { modelPin: job.modelKey }),
    });
    // Cancelling the scheduler run takes the prompt back, or stops exactly the
    // turn it started; the run still settles from its own result.
    const cancel = () => {
      void (async () => {
        if (await deps.host.withdraw({ sessionId, clientMessageId })) return;
        await bridge.requestWorker(
          "agent/cancel",
          { sessionId, expectedClientMessageId: clientMessageId, withdrawInput: true },
          15_000,
          { settleOnExit: true, failFast: true, meta: RESUME_META },
        );
      })().catch(() => {});
    };
    signal?.addEventListener("abort", cancel, { once: true });
    let outcome: HostInputOutcome;
    try {
      outcome = await run;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
    switch (outcome.status) {
      case "ended":
        return { text: outcome.text ?? "", reason: outcome.reason ?? "done" };
      case "skipped":
        // A person has to resume the queue, or the earlier prompt has to run first.
        return { text: outcome.message, reason: "needs-human" };
      case "withdrawn":
        return { text: "", reason: "aborted_streaming" };
      case "unconfirmed":
        throw new Error("这次定时消息的结果未确认，不会自动重发。请在对话中核对。");
      case "failed":
        if (outcome.code === ErrorCodes.SessionArchived) return ARCHIVED;
        if (outcome.code !== ErrorCodes.SessionNotFound) throw new Error(outcome.message);
        break;
      case "unavailable":
        if (await deps.host.archived(sessionId)) return ARCHIVED;
    }
    // A missing bound conversation is rare and consequential, so notify even while focused.
    await deps.notifyMissingTarget(job);
    return {
      text: "",
      reason: "resume-target-missing",
      stop: { reason: "续接的对话已被删除,已停止该定时任务" },
    };
  };
}
