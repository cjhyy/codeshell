import { SettingsManager, modelEntriesFromConnections } from "@cjhyy/code-shell-core";
import { isFeatureEnabled } from "@cjhyy/code-shell-core/extension";
import {
  getMergedCatalog,
  readWorkspaceProfile,
  type CronJob,
} from "@cjhyy/code-shell-core/internal";
import {
  AutomationTargetBlockedError,
  planAutomationNewSession,
} from "../shared/automation-dispatch.js";
import type { AutomationProfileView } from "../shared/automation-target.js";

/** Current saved digital human as automation sees it: approved runtime only, never a hint. */
export function readAutomationProfileView(name: string): AutomationProfileView | undefined {
  const profile = readWorkspaceProfile(name);
  if (!profile) return undefined;
  return {
    name: profile.name,
    ...(profile.runtime ? { runtime: profile.runtime } : {}),
    ...(profile.permissionCeiling ? { permissionCeiling: profile.permissionCeiling } : {}),
  };
}

/** External runtimes the product currently permits, from the user's own flags. */
export function approvedAutomationRuntimes(cwd: string): readonly string[] {
  const settings = new SettingsManager(cwd, "full").getForScope("user") as {
    featureFlags?: Record<string, boolean>;
  };
  return isFeatureEnabled(settings.featureFlags ?? {}, "external_agent_runtime") ? ["codex"] : [];
}

/**
 * What a task's target is checked against when it is saved: the model
 * connections this project can actually use (a connection without its key is
 * not usable) and the external runtimes currently permitted.
 */
export function automationTargetCatalog(cwd: string): AutomationTargetCatalog {
  const settings = new SettingsManager(cwd, "full").get() as {
    modelConnections?: unknown[];
    credentials?: unknown[];
  };
  const entries = Array.isArray(settings.modelConnections)
    ? modelEntriesFromConnections(
        settings.modelConnections as never[],
        (Array.isArray(settings.credentials) ? settings.credentials : []) as never[],
        getMergedCatalog(),
      )
    : [];
  return {
    modelKeys: entries
      .filter((entry) => (entry as { needsKey?: boolean }).needsKey === false || !!entry.apiKey)
      .map((entry) => entry.key),
    externalRuntimes: approvedAutomationRuntimes(cwd),
  };
}

export interface AutomationTargetCatalog {
  modelKeys: readonly string[];
  externalRuntimes: readonly string[];
}

/** A refused target fails this run with its reason; nothing else is started instead. */
export function refuseAutomationTarget(reason: string): never {
  throw new AutomationTargetBlockedError(reason);
}

/** The part of a freshly built headless Engine the target needs. */
export interface AutomationTargetEngine {
  getModelPool(): { list(): readonly { key: string }[] };
  switchModel(key: string, opts?: { persist?: boolean; effort?: string }): unknown;
}

export interface AutomationTargetApplication {
  selection?: { model: string; effort?: string };
  runOptions: { profileChoice?: { kind: "profile"; name: string } };
}

/**
 * Apply a task's digital human / model to its own headless Engine before the run.
 * The decision is recomputed from the current definitions and the Engine's own
 * model directory; anything that cannot be honoured exactly blocks the run.
 */
export function applyAutomationTarget(
  job: Pick<CronJob, "workspaceProfile" | "modelKey" | "permissionLevel">,
  engine: AutomationTargetEngine,
  readProfile: (name: string) => AutomationProfileView | undefined,
): AutomationTargetApplication {
  const keys = engine
    .getModelPool()
    .list()
    .map((entry) => entry.key);
  const plan = planAutomationNewSession(job, readProfile, keys);
  if (plan.kind === "blocked") refuseAutomationTarget(plan.reason);
  if (plan.kind === "external")
    refuseAutomationTarget(
      `模型 ${plan.modelKey} 属于外部底座，只能经外部对话的正式入口启动，不能在 CodeShell 引擎里运行；本轮没有启动。`,
    );
  if (plan.kind === "legacy") return { runOptions: {} };
  if (plan.modelKey) {
    try {
      // persist:false keeps the task's model off the workbench default.
      engine.switchModel(plan.modelKey, {
        persist: false,
        ...(plan.effort ? { effort: plan.effort } : {}),
      });
    } catch (error) {
      refuseAutomationTarget(
        `模型 ${plan.modelKey} 无法按任务设置启动（${(error as Error).message}）；本轮没有启动。`,
      );
    }
  }
  return {
    ...(plan.modelKey && {
      selection: { model: plan.modelKey, ...(plan.effort && { effort: plan.effort }) },
    }),
    runOptions: plan.profileName
      ? { profileChoice: { kind: "profile", name: plan.profileName } }
      : {},
  };
}

/** Core's own ceiling refusal (run-workspace) becomes an explicit target refusal. */
export function automationCeilingRefusal(error: unknown): AutomationTargetBlockedError | undefined {
  return (error as { code?: unknown } | null)?.code === "PROFILE_PERMISSION_CEILING"
    ? new AutomationTargetBlockedError(
        `${(error as Error).message}（任务按只读或分级审批运行，数字人的权限上限不允许这种方式；本轮没有启动。）`,
      )
    : undefined;
}
