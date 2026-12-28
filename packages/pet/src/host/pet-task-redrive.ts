import {
  petLongTaskResumePrompt,
  type PetLongTask,
  type PetLongTaskControlResult,
} from "../index.js";
import type { PetLongTaskCoordinatorOptions } from "./pet-long-task-coordinator.js";
import {
  petDelegationClientMessageId,
  type PetWorkDelegationLaunch,
} from "./pet-work-delegation-host.js";
import { runFence } from "./pet-long-task-run-identity.js";
import { immediateWorkPrefix, withdrawTaskInput, pendingSubmission } from "./pet-long-task-stop.js";

/** Retry and resume keep the original business Session and its verified target.
 * Only an ordinary legacy task may use the live Goal shortcut.
 */
export class PetTaskRedrive {
  private readonly pending = new Set<string>();
  private readonly now: () => number;
  constructor(
    private readonly options: PetLongTaskCoordinatorOptions,
    private readonly delegationStarted: (task: PetLongTask) => Promise<void>,
    private readonly notifyClosed: (task: PetLongTask) => Promise<void>,
    private readonly bindReceipt: (
      task: PetLongTask,
      launch: PetWorkDelegationLaunch,
    ) => Promise<void>,
  ) {
    this.now = options.now ?? Date.now;
  }

  async run(action: "resume" | "retry", task: PetLongTask): Promise<PetLongTaskControlResult> {
    if (this.pending.has(task.id))
      return { ok: false, code: "invalid-state", message: "已有一次续办正在提交。" };
    this.pending.add(task.id);
    try {
      if (action === "retry" && pendingSubmission(task)) return await this.retryUnconfirmed(task);
      return await this[action](task);
    } finally {
      this.pending.delete(task.id);
    }
  }

  private async retryUnconfirmed(task: PetLongTask): Promise<PetLongTaskControlResult> {
    try {
      if (
        !(await withdrawTaskInput(this.options.worker, task)) ||
        this.options.store.get(task.id)?.revision !== task.revision
      )
        return {
          ok: false,
          code: "invalid-state",
          message: "The previous attempt changed. Check its status first.",
        };
      const withdrawn = await this.options.store.transition(task.id, {
        ...runFence(task),
        kind: "interrupted",
        refused: true,
        at: this.now(),
        reason: "Previous input withdrawn for an explicit retry",
      });
      if (withdrawn.status !== "interrupted" || withdrawn.clientMessageId !== task.clientMessageId)
        return { ok: false, code: "invalid-state", message: "Work attempt changed" };
      return await this.retry(withdrawn);
    } catch (error) {
      return { ok: false, code: "worker-error", message: String(error) };
    }
  }

  private async redriveFields(task: PetLongTask) {
    if (!task.executionTarget)
      return task.verificationMode === "goal" ? { goalObjective: task.objective } : {};
    const selection = {
      executionTarget: task.executionTarget,
      executionBinding: task.executionBinding,
    };
    if (task.verificationMode !== "goal") return selection;
    const state = await this.options.worker.requestWorker(
      "agent/goalGet",
      { sessionId: task.sessionId },
      10_000,
      { meta: { origin: "host", producer: "pet-long-task-resume-get" } },
    );
    const goal = state.ok
      ? (state.result as { goal?: string; goalId?: string; revision?: number; paused?: boolean })
      : undefined;
    if (
      !goal?.goalId ||
      typeof goal.goalId !== "string" ||
      goal.goal !== task.objective ||
      !goal.revision ||
      !Number.isSafeInteger(goal.revision) ||
      goal.revision < 1 ||
      goal.paused !== false
    )
      throw Error("原 Goal 已暂停或无法核验，未覆盖原目标。");
    return { ...selection, goalContinuation: { goalId: goal.goalId, revision: goal.revision } };
  }

  private async unconfirmed(task: PetLongTask): Promise<PetLongTaskControlResult> {
    const reason = "原输入是否送达尚未确认，未重新发送。";
    const current = this.options.store.get(task.id);
    if (current?.submissionPending && current.clientMessageId === task.clientMessageId)
      await this.options.store.transition(task.id, {
        kind: "interrupted",
        at: this.now(),
        reason,
        attempt: task.attempt,
        clientMessageId: task.clientMessageId,
      });
    return { ok: false, code: "worker-error", message: reason };
  }

  private async resume(task: PetLongTask): Promise<PetLongTaskControlResult> {
    if (task.status !== "paused" && task.status !== "interrupted") {
      return {
        ok: false,
        code: "invalid-state",
        message: "Only paused or interrupted tasks resume",
      };
    }
    const resumed = await this.options.store.transition(task.id, {
      kind: "resumed",
      at: this.now(),
    });
    let handedOff = false;
    try {
      if (
        !resumed.executionTarget &&
        !resumed.originClientMessageId.startsWith(immediateWorkPrefix) &&
        (await this.options.worker.hasLiveWorker(resumed.sessionId)) &&
        (await this.resumePersistedGoal(resumed))
      ) {
        return { ok: true, task: this.options.store.get(task.id) ?? resumed };
      }
      const prepared = await this.options.store.transition(task.id, {
        kind: "run-prepared",
        at: this.now(),
        attempt: resumed.attempt,
        clientMessageId: petDelegationClientMessageId(
          `${task.originClientMessageId}:resume:${resumed.revision}`,
        ),
      });
      const launch = await this.options.launcher.start({
        clientMessageId: `${task.originClientMessageId}:resume:${resumed.revision}`,
        task: petLongTaskResumePrompt(resumed),
        ...(await this.redriveFields(resumed)),
        workspacePath: resumed.workspacePath,
        targetSessionId: resumed.sessionId,
        ...(resumed.completionTarget ? { completionTarget: resumed.completionTarget } : {}),
        redrive: true,
      });
      handedOff = true;
      if (launch.uncertain || launch.sessionId !== task.sessionId)
        return this.unconfirmed(prepared);
      await this.bindReceipt(prepared, launch);
      if (this.options.store.get(task.id)?.submissionPending)
        await this.options.store.transition(task.id, {
          kind: "started",
          at: this.now(),
          clientMessageId: prepared.clientMessageId,
          attempt: prepared.attempt,
        });
      const current = this.options.store.get(task.id) ?? resumed;
      await this.delegationStarted(current);
      return { ok: true, task: current };
    } catch (error) {
      if (handedOff)
        return { ok: false, code: "worker-error", message: "原输入已提交，记录未确认，请勿重发。" };
      const interrupted = await this.options.store.transition(task.id, {
        kind: "interrupted",
        refused: true,
        at: this.now(),
        reason: error instanceof Error ? error.message : String(error),
      });
      return {
        ok: false,
        code: "worker-error",
        message: interrupted.waitingFor ?? "The task could not resume",
      };
    }
  }

  private async resumePersistedGoal(task: PetLongTask): Promise<boolean> {
    const state = await this.options.worker.requestWorker(
      "agent/goalGet",
      { sessionId: task.sessionId },
      10_000,
      { meta: { origin: "host", producer: "pet-long-task-resume-get" } },
    );
    if (!state.ok) return false;
    const goal = state.result as {
      goal?: string | null;
      goalId?: string;
      revision?: number;
      paused?: boolean;
    };
    if (!goal.goalId || !goal.revision) return false;
    const updated = await this.options.worker.requestWorker(
      "agent/goalUpdate",
      {
        sessionId: task.sessionId,
        paused: false,
        continues: true,
        expectedGoalId: goal.goalId,
        expectedRevision: goal.revision,
      },
      10_000,
      { meta: { origin: "host", producer: "pet-long-task-goal-resume" } },
    );
    if (!updated.ok) return false;
    return (updated.result as { updated?: boolean } | undefined)?.updated === true;
  }

  private async retry(task: PetLongTask): Promise<PetLongTaskControlResult> {
    if (task.status !== "failed" && task.status !== "interrupted") {
      return {
        ok: false,
        code: "invalid-state",
        message: "Only failed or interrupted tasks retry",
      };
    }
    const retrying = await this.options.store.transition(task.id, {
      kind: "retrying",
      at: this.now(),
      clientMessageId: petDelegationClientMessageId(
        `${task.originClientMessageId}:retry:${task.attempt + 1}`,
      ),
    });
    let handedOff = false;
    try {
      const launch = await this.options.launcher.start({
        clientMessageId: `${task.originClientMessageId}:retry:${retrying.attempt}`,
        task: petLongTaskResumePrompt(retrying),
        ...(await this.redriveFields(retrying)),
        workspacePath: retrying.workspacePath,
        targetSessionId: retrying.sessionId,
        ...(retrying.completionTarget ? { completionTarget: retrying.completionTarget } : {}),
        // A delegation the worker never accepted never delivered its brief.
        // (A retry clears startedAt, so earlier accepted attempts count too.)
        ...(task.startedAt !== undefined || task.events.some((event) => event.kind === "started")
          ? { redrive: true }
          : {}),
      });
      handedOff = true;
      if (launch.uncertain || launch.sessionId !== task.sessionId)
        return this.unconfirmed(retrying);
      await this.bindReceipt(retrying, launch);
      const started = await this.options.store.transition(task.id, {
        kind: "started",
        at: this.now(),
        message: `Retry attempt ${retrying.attempt} started`,
      });
      // The failed attempt's closure spent the automatic rule; arm it again.
      await this.delegationStarted(started);
      return { ok: true, task: started };
    } catch (error) {
      if (handedOff)
        return { ok: false, code: "worker-error", message: "原输入已提交，记录未确认，请勿重发。" };
      const failed = await this.options.store.transition(task.id, {
        kind: "failed",
        at: this.now(),
        error: error instanceof Error ? error.message : String(error),
      });
      await this.notifyClosed(failed);
      return {
        ok: false,
        code: "worker-error",
        message: failed.lastError ?? "The retry could not start",
      };
    }
  }
}
