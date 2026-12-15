import { isBuiltinRuntimeId } from "./external-runtime-models.js";
import { executionRuntimeId, type ProfileRuntimePreference } from "./session-execution-model.js";

/** What automation needs to know about a saved digital human. */
export interface AutomationProfileView {
  name: string;
  /** Approved preference only; an imported runtimeHint is never adopted here. */
  runtime?: ProfileRuntimePreference;
  permissionCeiling?: string;
}

export interface AutomationTarget {
  workspaceProfile?: string | null;
  modelKey?: string | null;
}

export class AutomationTargetError extends Error {
  constructor(
    readonly code:
      | "AUTOMATION_PROFILE_MISSING"
      | "AUTOMATION_PERSONA_UNREACHABLE"
      | "AUTOMATION_MODEL_INVALID"
      | "AUTOMATION_TARGET_UNAVAILABLE",
    message: string,
  ) {
    super(message);
  }
}

const MODEL_KEY = /^[^\0-\x1f]{1,512}$/;

/**
 * Validate the effective target of a task definition before it is saved: the
 * named digital human must exist, an explicit model key must be well formed,
 * and a digital human cannot be paired with a base that has no persona channel.
 * Model availability is re-checked at dispatch, when the directory is current.
 */
export function validateAutomationTarget(
  target: AutomationTarget,
  readProfile: (name: string) => AutomationProfileView | undefined,
): AutomationProfileView | undefined {
  if (target.modelKey != null && (!MODEL_KEY.test(target.modelKey) || !target.modelKey.trim()))
    throw new AutomationTargetError("AUTOMATION_MODEL_INVALID", "模型键无效，请重新选择模型。");
  if (target.workspaceProfile == null) return undefined;
  const profile = readProfile(target.workspaceProfile);
  if (!profile)
    throw new AutomationTargetError(
      "AUTOMATION_PROFILE_MISSING",
      `数字人 ${target.workspaceProfile} 不存在或已删除，请重新选择。`,
    );
  if (target.modelKey != null) {
    const runtime = executionRuntimeId(target.modelKey);
    if (runtime !== "native" && !isBuiltinRuntimeId(runtime))
      throw new AutomationTargetError(
        "AUTOMATION_PERSONA_UNREACHABLE",
        `模型 ${target.modelKey} 所在的运行时没有承载数字人人设的通道；请换模型或不指定数字人。`,
      );
  }
  return profile;
}
