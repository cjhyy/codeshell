import type { CronJob } from "@cjhyy/code-shell-core/internal";
import type { AutomationProfileView } from "./automation-target.js";
import { executionRuntimeId, profileRuntimeModelKey } from "./session-execution-model.js";
import { externalRuntimeModelKey, isBuiltinRuntimeId } from "./external-runtime-models.js";

/**
 * Dispatch-time decision for a scheduled task's optional digital human / model.
 * Computed again right before each start from the current definitions; a target
 * that cannot be honoured exactly is blocked with a reason, never substituted.
 */
type TargetJob = Pick<CronJob, "workspaceProfile" | "modelKey" | "permissionLevel">;

export type AutomationDispatchBlockCode =
  | "AUTOMATION_PROFILE_MISSING"
  | "AUTOMATION_RUNTIME_UNSUPPORTED"
  | "AUTOMATION_MODEL_UNAVAILABLE"
  | "AUTOMATION_RESUME_CONFLICT"
  | "AUTOMATION_RESUME_PERMISSION"
  | "AUTOMATION_PERMISSION_UNSUPPORTED";

export interface AutomationDispatchBlocked {
  kind: "blocked";
  code: AutomationDispatchBlockCode;
  reason: string;
}

export type AutomationNewSessionPlan =
  /** No target fields: the task keeps its pre-existing behaviour exactly. */
  | { kind: "legacy" }
  | { kind: "native"; profileName?: string; modelKey?: string; effort?: string }
  /**
   * A new Session on an external runtime, started through the formal external
   * entry held to read-only (runtime tools off, Host read tools only, no
   * approval prompts). Never run in the native Engine instead.
   */
  | { kind: "external"; modelKey: string; profileName?: string }
  | AutomationDispatchBlocked;

export type AutomationResumePlan =
  | { kind: "legacy" }
  /** Narrow-only restrictions for the resumed turn; the Session's own grants cannot lift them. */
  | { kind: "bound"; permissionCeiling?: "plan"; allowBackgroundShells?: false }
  /**
   * The Session runs on an external runtime: this turn goes through that
   * Session's formal external start entry, held to read-only (runtime tools off,
   * Host read tools only, no approval prompts). Never switched to native.
   */
  | { kind: "external"; modelKey: string }
  | AutomationDispatchBlocked;

/** What the resumed Session is durably bound to. */
export interface ResumeSessionBinding {
  profileName?: string;
  /** True only when the Session's recorded model is exactly the one this key names. */
  modelMatches(modelKey: string): boolean;
  /** The Session's persisted external runtime model key; absent for a native Session. */
  externalModelKey?: string;
}

/** External runtimes whose own tools can be switched off for one turn (Host tools only). */
const READ_ONLY_EXTERNAL_RUNTIMES: readonly string[] = ["codex"];

/** Code carried by a target refusal. */
export const AUTOMATION_TARGET_BLOCKED = "automation-target-blocked";

/**
 * A target that cannot be honoured exactly refuses THIS run only: the run ends
 * as a job error with the reason, the task stays enabled with its definition and
 * Session, and the next trigger decides again from the then-current state.
 * Permanent terminations (deleted / archived Session, revoked workspace) still
 * use `stop`.
 */
export class AutomationTargetBlockedError extends Error {
  readonly code = AUTOMATION_TARGET_BLOCKED;
  constructor(reason: string) {
    super(reason);
    this.name = "AutomationTargetBlockedError";
  }
}

const blocked = (code: AutomationDispatchBlockCode, reason: string): AutomationDispatchBlocked => ({
  kind: "blocked",
  code,
  reason,
});

function targetOf(job: TargetJob) {
  return { name: job.workspaceProfile ?? undefined, key: job.modelKey ?? undefined };
}

function readTargetProfile(
  name: string,
  readProfile: (name: string) => AutomationProfileView | undefined,
): AutomationProfileView | AutomationDispatchBlocked {
  return (
    readProfile(name) ??
    blocked(
      "AUTOMATION_PROFILE_MISSING",
      `数字人 ${name} 不存在或已删除；任务没有启动，请在任务里重新选择数字人。`,
    )
  );
}

/**
 * What an unattended external turn must be able to honour, checked before any
 * send. Only a runtime whose own tools can be switched off for one turn (Host
 * read tools only) qualifies, and only for a read-only task.
 */
function externalConstraint(
  job: TargetJob,
  key: string,
  profile: AutomationProfileView | undefined,
  approvedRuntimes?: readonly string[],
): AutomationDispatchBlocked | undefined {
  const runtime = executionRuntimeId(key);
  if (!READ_ONLY_EXTERNAL_RUNTIMES.includes(runtime))
    return blocked(
      "AUTOMATION_RUNTIME_UNSUPPORTED",
      `模型 ${key} 属于 ${runtime}，无法在每一轮关闭它自带的工具与子代理、只留宿主只读工具；任务没有启动，也不会改用其它底座。`,
    );
  if (approvedRuntimes && !approvedRuntimes.includes(runtime))
    return blocked(
      "AUTOMATION_RUNTIME_UNSUPPORTED",
      `外部底座 ${runtime} 当前没有启用；任务没有启动，也不会改用 CodeShell。请先在设置里启用外部运行时。`,
    );
  if (profile?.runtime?.effort && profile.runtime.id === runtime)
    return blocked(
      "AUTOMATION_RUNTIME_UNSUPPORTED",
      `数字人 ${profile.name} 设定了推理强度 ${profile.runtime.effort}，外部底座的任务无法按任务施加；任务没有启动。请去掉数字人的推理强度，或改用 CodeShell 模型。`,
    );
  if ((job.permissionLevel ?? "read-only") !== "read-only")
    return blocked(
      "AUTOMATION_PERMISSION_UNSUPPORTED",
      "外部底座的定时任务目前只支持只读：无人值守时没人能逐次批准写操作，也无法证明它的子任务继承权限；任务没有启动。请改为只读，或改用 CodeShell 模型。",
    );
  return undefined;
}

function planExternalNewSession(
  job: TargetJob,
  key: string,
  profile: AutomationProfileView | undefined,
  approvedRuntimes?: readonly string[],
): AutomationNewSessionPlan {
  return (
    externalConstraint(job, key, profile, approvedRuntimes) ?? {
      kind: "external",
      modelKey: key,
      ...(profile && { profileName: profile.name }),
    }
  );
}

/**
 * New-session runs. `availableKeys` is the current native model directory and
 * `approvedRuntimes` the external runtimes the product currently permits; the
 * Host's pre-dispatch check omits both (it cannot see them), and the runner /
 * the external entry repeats the decision with them right before the start.
 */
export function planAutomationNewSession(
  job: TargetJob,
  readProfile: (name: string) => AutomationProfileView | undefined,
  availableKeys?: readonly string[],
  approvedRuntimes?: readonly string[],
): AutomationNewSessionPlan {
  const { name, key } = targetOf(job);
  if (!name && !key) return { kind: "legacy" };
  const profile = name ? readTargetProfile(name, readProfile) : undefined;
  if (profile && "kind" in profile) return profile;
  if (key) {
    if (executionRuntimeId(key) !== "native")
      return planExternalNewSession(job, key, profile, approvedRuntimes);
    if (availableKeys && !availableKeys.includes(key))
      return blocked(
        "AUTOMATION_MODEL_UNAVAILABLE",
        `模型 ${key} 当前不在模型目录里；任务没有启动，也不会换用其它模型。请重新选择模型。`,
      );
    // The explicit model wins; the digital human's effort applies only to its own model.
    const runtime = profile?.runtime;
    let effort: string | undefined;
    if (runtime?.effort && runtime.id === "native" && availableKeys) {
      try {
        if (profileRuntimeModelKey(runtime, availableKeys) === key) effort = runtime.effort;
      } catch {
        effort = undefined;
      }
    }
    return {
      kind: "native",
      ...(name && { profileName: name }),
      modelKey: key,
      ...(effort && { effort }),
    };
  }
  const runtime = profile?.runtime;
  if (!runtime) return { kind: "native", profileName: name };
  if (runtime.id !== "native") {
    // The digital human's approved base, by its exact model; never a guess.
    if (!isBuiltinRuntimeId(runtime.id) || !runtime.model)
      return blocked(
        "AUTOMATION_RUNTIME_UNSUPPORTED",
        `数字人 ${name} 偏好的底座 ${runtime.id} 没有指定可直接启动的模型；任务没有启动，也不会改用 CodeShell。请在任务里指定模型，或给数字人选定模型。`,
      );
    return planExternalNewSession(
      job,
      externalRuntimeModelKey(runtime.id, runtime.model),
      profile,
      approvedRuntimes,
    );
  }
  if (!availableKeys) return { kind: "native", profileName: name };
  try {
    const modelKey = profileRuntimeModelKey(runtime, availableKeys);
    return {
      kind: "native",
      profileName: name,
      modelKey,
      ...(runtime.effort && { effort: runtime.effort }),
    };
  } catch (error) {
    return blocked("AUTOMATION_MODEL_UNAVAILABLE", (error as Error).message);
  }
}

/**
 * "Continue this conversation" runs. Without target fields the legacy resume is
 * untouched. With them, the Session must already be bound to exactly that
 * digital human / model, and the task's tier must be enforceable per tool.
 */
export function planAutomationResume(
  job: TargetJob,
  session: ResumeSessionBinding | undefined,
  readProfile: (name: string) => AutomationProfileView | undefined,
): AutomationResumePlan {
  const { name, key } = targetOf(job);
  if (!name && !key) return { kind: "legacy" };
  const choice = "请把任务改绑为这个对话当前的设置，或改为每次新建对话运行。";
  if (!session)
    return blocked("AUTOMATION_RESUME_CONFLICT", `读不到续接对话的绑定，任务没有启动。${choice}`);
  if (name) {
    const profile = readTargetProfile(name, readProfile);
    if ("kind" in profile) return profile;
    if (session.profileName !== name)
      return blocked(
        "AUTOMATION_RESUME_CONFLICT",
        `任务指定数字人 ${name}，但续接的对话${session.profileName ? `绑定的是 ${session.profileName}` : "没有绑定数字人"}。${choice}`,
      );
  }
  if (session.externalModelKey !== undefined)
    return planExternalResume(job, session.externalModelKey, choice, readProfile);
  if (key) {
    if (executionRuntimeId(key) !== "native")
      return blocked(
        "AUTOMATION_RESUME_CONFLICT",
        `任务指定外部模型 ${key}，但续接的对话运行在 CodeShell；任务没有启动，也不会改换底座。${choice}`,
      );
    if (!session.modelMatches(key))
      return blocked(
        "AUTOMATION_RESUME_CONFLICT",
        `任务指定模型 ${key}，但无法确认续接的对话正在使用这个模型。${choice}`,
      );
  }
  const level = job.permissionLevel ?? "read-only";
  if (level === "full") return { kind: "bound" };
  if (level === "workspace-write")
    return blocked(
      "AUTOMATION_RESUME_PERMISSION",
      "续接对话时无法把每次工具调用精确限制在“工作区可写”；任务没有启动。请改为只读或完全权限，或改为每次新建对话运行。",
    );
  return { kind: "bound", permissionCeiling: "plan", allowBackgroundShells: false };
}

/** A targeted resume of a Session that runs on an external runtime. */
function planExternalResume(
  job: TargetJob,
  sessionKey: string,
  choice: string,
  readProfile: (name: string) => AutomationProfileView | undefined,
): AutomationResumePlan {
  const { name, key } = targetOf(job);
  if (key && key !== sessionKey)
    return blocked(
      "AUTOMATION_RESUME_CONFLICT",
      `任务指定模型 ${key}，但续接的对话运行在 ${sessionKey}；任务没有启动，也不会改换底座。${choice}`,
    );
  const profile = name ? readProfile(name) : undefined;
  return externalConstraint(job, sessionKey, profile) ?? { kind: "external", modelKey: sessionKey };
}
