import { AsyncLocalStorage } from "node:async_hooks";
import { dirname, join } from "node:path";
import {
  CronScheduler,
  CronStore,
  cronRunOutcome,
  defaultCronStorePath,
  type CronRunResult,
} from "@cjhyy/code-shell-core/internal";
import {
  createAutomation,
  updateAutomation,
  deleteAutomation,
  pauseAutomation,
  resumeAutomation,
  runAutomationNow,
  cancelAutomationRun,
  reloadAutomations,
  listAutomations,
  getAutomation,
  listAutomationsForResumeSession,
  setAutomationScheduler,
} from "../../main/automation-service.js";
import { desktopAutomationAuthorityDeps } from "../../main/automation-authority.js";
import { runNativePluginAutomation } from "../../main/native-plugin-automations.js";
import { logger, nativePluginHostCapabilityGranted } from "@cjhyy/code-shell-core";
import { isFeatureEnabled } from "@cjhyy/code-shell-core/extension";
import { readUserFeatureFlags } from "../../main/capability-modules-env.js";
import { createAutomationFromPluginTemplate } from "../../main/plugin-automation-service.js";
import { createDesktopPanelAutomationHost } from "../../main/panel-automation-host.js";
import { isPetRuleScheduleJob } from "@cjhyy/code-shell-pet/host";
import { CronExecutionReceipts, noticeFor, type CronNotice } from "./execution-receipts.js";
import { CronPeer, nodeCronPort } from "./peer.js";
import type { CronCommand } from "./commands.js";

export function attachCronStorage(
  port: import("node:worker_threads").MessagePort,
  file = defaultCronStorePath(),
) {
  const grants = new AsyncLocalStorage<{ permit: Int32Array; beforeCommit?: () => void }>();
  const check = () => {
    const grant = grants.getStore();
    grant?.beforeCommit?.();
    const p = grant?.permit;
    if (p && Atomics.compareExchange(p, 0, 0, 1) === -1)
      throw Error("Automation change was withdrawn");
  };
  const store = new CronStore(file, { strictRead: true, beforeCommit: check });
  const scheduler = new CronScheduler(store);
  const receipts = new CronExecutionReceipts(join(dirname(file), "cron-deliveries.json"), store);
  const active = new Map<string, string>();
  const pending = new Map<string, CronNotice>();
  const delivering = new Set<string>();
  /** Runs that ended while their receipt could not be written. The journal may lack it as well. */
  const unsaved = new Map<string, CronNotice>();
  const unreadable = new Set<string>();
  let started = false,
    stopped = false;
  let retry: NodeJS.Timeout | undefined;
  let recoveryRetry: NodeJS.Timeout | undefined;
  function recover() {
    if (stopped || !scheduler.isTimerOwner()) return;
    let busy = false;
    const records = receipts.recover((jobId, id) => {
      const ended = unsaved.get(id);
      if (ended) return ended;
      try {
        const free = store.recoverTrigger(jobId, id);
        if (!free && !active.has(jobId)) busy = true;
        return free;
      } catch (error) {
        // Tried again later. It must not stop the scheduler or keep other tasks waiting.
        busy = true;
        if (!unreadable.has(id))
          logger.warn("cron_receipt.not_recovered", { jobId, error: String(error) });
        unreadable.add(id);
        return false;
      }
    });
    unsaved.clear();
    for (const row of records) pending.set(row.id, row.notice);
    flush();
    clearTimeout(recoveryRetry);
    if (busy) recoverLater();
  }
  function recoverLater() {
    clearTimeout(recoveryRetry);
    recoveryRetry = setTimeout(() => {
      try {
        recover();
      } catch {
        recoverLater();
      }
    }, 1000).unref();
  }
  function flush() {
    if (stopped) return;
    for (const [id, notice] of pending) {
      if (delivering.has(id)) continue;
      delivering.add(id);
      void peer
        .call("deliver", notice)
        .then(() => {
          receipts.acknowledge(id);
          pending.delete(id);
        })
        .catch(() => {
          if (!stopped && !retry)
            retry = setTimeout(() => {
              retry = undefined;
              flush();
            }, 1000).unref();
        })
        .finally(() => delivering.delete(id));
    }
  }
  /** False while the tasks cannot be loaded; the scheduler keeps trying on its own. */
  function start() {
    if (!started) launch();
    try {
      scheduler.refreshShared();
      return true;
    } catch {
      return false;
    }
  }
  function launch() {
    setAutomationScheduler(scheduler);
    scheduler.setDefinitionListener((id) => {
      void peer.call("definition", id).catch(() => {});
    });
    scheduler.setExecutor(async (job, signal, triggerId) => {
      // The claim would take an unsaved run for a lost one.
      if (unsaved.size) recover();
      const { id, lost } = receipts.claim(job, triggerId);
      for (const row of lost) pending.set(row.id, row.notice);
      if (lost.length) flush();
      active.set(job.id, id);
      void peer.call("started", job.id).catch(() => {});
      const stopIfCurrent = scheduler.definitionStop(job);
      const result = await peer.call<CronRunResult>("execute", job, signal);
      if (result.stop && !signal.aborted) {
        // A stop from an older occurrence may arrive after the task was rebound,
        // retargeted or narrowed; it then ends only this run, never the new definition.
        if (stopIfCurrent(result.stop.reason)) return { stoppedReason: result.stop.reason };
        throw new Error(`本轮按已被修改的旧定义结束：${result.stop.reason}`);
      }
      return cronRunOutcome(result);
    });
    scheduler.setJobEventListener((event) => {
      if (event.type === "job_start") return;
      // A missed occurrence is its own notice. The job may still be executing an earlier one.
      const missed = event.type === "job_missed";
      const id = missed ? receipts.missed(event) : active.get(event.job.id);
      if (!id) return;
      let notice: CronNotice = event;
      if (!missed) {
        active.delete(event.job.id);
        try {
          notice = receipts.finish(id, event);
        } catch {
          unsaved.set(id, noticeFor(event));
          recoverLater();
          return;
        }
      }
      pending.set(id, notice);
      flush();
    });
    scheduler.startShared({ host: "desktop", onElected: recover });
    started = true;
    flush();
  }
  async function command(cmd: CronCommand) {
    if (!started || stopped) throw Error("Automation scheduler is unavailable");
    // Tasks that will not run must not look scheduled: report why they could not be loaded.
    // Stopping a run does not depend on them.
    if (cmd.method !== "cancel" && !scheduler.isTimerOwner()) scheduler.refreshShared();
    const deps = desktopAutomationAuthorityDeps;
    switch (cmd.method) {
      case "list":
        return listAutomations();
      case "get":
        return getAutomation(cmd.input);
      case "forSession":
        return listAutomationsForResumeSession(cmd.input, deps());
      case "create":
        return createAutomation(cmd.input, deps());
      case "update":
        return updateAutomation(cmd.input.id, cmd.input.patch, deps(), cmd.input.scope);
      case "delete":
        return deleteAutomation(cmd.input);
      case "pause":
        return pauseAutomation(cmd.input);
      case "resume":
        return resumeAutomation(cmd.input);
      case "runNow":
        check();
        return runAutomationNow(cmd.input);
      case "cancel":
        check();
        return cancelAutomationRun(cmd.input);
      case "reload":
        return reloadAutomations();
      case "nativePlugin": {
        const { sessionId, operation, requestId, grantId, installKey, digest, expiresAtMs } =
          cmd.input;
        const authority = deps();
        const grant = grants.getStore();
        if (!grant) throw Error("CANCELLED");
        const { permit } = grant;
        const assertCurrent = () => {
          if (stopped || Atomics.load(permit, 0) === -1) throw Error("CANCELLED");
          if (Date.now() >= expiresAtMs) throw Error("TIMEOUT");
          if (
            !isFeatureEnabled(readUserFeatureFlags(process.cwd()), "native_plugins") ||
            !nativePluginHostCapabilityGranted(installKey, digest, "automations")
          )
            throw Error("PERMISSION_DENIED");
        };
        // The store lock can outlast approval or the worker deadline. Check
        // again under that lock and never lend the check to a later timer.
        grant.beforeCommit = assertCurrent;
        try {
          return await runNativePluginAutomation(
            sessionId,
            operation,
            assertCurrent,
            {
              ...authority,
              resolveSessionAuthority: async (id) => {
                const session = await authority.resolveSessionAuthority(id);
                // Check the originating worker after the durable Session lookup.
                if (!(await peer.call<boolean>("authorize", grantId))) throw Error("CANCELLED");
                return session;
              },
            },
            requestId,
          );
        } finally {
          delete grant.beforeCommit;
        }
      }
      case "template": {
        const { installKey, templateId, expectedRevision, workspace } = cmd.input;
        return createAutomationFromPluginTemplate(
          installKey,
          templateId,
          expectedRevision,
          workspace,
          deps(),
        );
      }
      case "panel": {
        const { scope, method, params, grantId } = cmd.input;
        return createDesktopPanelAutomationHost(deps).call(
          {
            ...scope,
            isAuthorized: () => peer.call<boolean>("authorize", grantId),
            assertAuthorized: () => {
              const permit = grants.getStore()?.permit;
              if (!permit || Atomics.load(permit, 0) === -1)
                throw Error("Panel authorization expired");
              // runNow has no definition commit. The scheduler starts it in the same turn.
              if (method === "automations.runNow") check();
            },
          },
          method,
          params,
        );
      }
      case "petList":
        return scheduler.list().filter(isPetRuleScheduleJob);
      case "petCreate": {
        const { name, schedule, prompt, options } = cmd.input;
        if (!isPetRuleScheduleJob(options)) throw Error("Invalid scheduled Mimi job");
        return scheduler.create(name, schedule, prompt, options);
      }
      case "petDelete": {
        const job = scheduler.get(cmd.input);
        return !!job && isPetRuleScheduleJob(job) && scheduler.delete(job.id);
      }
      default:
        throw Error("Unknown automation operation");
    }
  }
  async function stop() {
    stopped = true;
    clearTimeout(retry);
    clearTimeout(recoveryRetry);
    scheduler.setExecutionEnabled(false);
    await Promise.allSettled([...active.keys()].map((id) => scheduler.abort(id)));
    setAutomationScheduler(null);
  }
  const peer: CronPeer = new CronPeer(
    nodeCronPort(port),
    async (method, params) => {
      if (method === "start") return start();
      if (method === "stop") return stop();
      if (method !== "command") throw Error("Unknown automation storage request");
      const { cmd, permit } = params as { cmd: CronCommand; permit: Int32Array };
      return grants.run({ permit }, () => command(cmd));
    },
    () => {
      void stop();
    },
  );
  return peer;
}
