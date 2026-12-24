import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SettingsManager, resolveLLMConfigForTag, sessionsRoot } from "@cjhyy/code-shell-core";
import type { CronJob } from "@cjhyy/code-shell-core/internal";
import { isDesktopSessionId } from "../shared/disk-session-query.js";
import {
  planAutomationResume,
  type AutomationResumePlan,
  type ResumeSessionBinding,
} from "../shared/automation-dispatch.js";
import type { AutomationProfileView } from "../shared/automation-target.js";
import { persistedExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import { readAutomationProfileView } from "./automation-target-run.js";

interface PersistedBinding {
  cwd?: unknown;
  model?: unknown;
  provider?: unknown;
  modelConnectionId?: unknown;
  profileChoice?: { kind?: unknown; name?: unknown };
  workspaceProfile?: unknown;
}

export interface ResumeTargetDeps {
  /** Must re-read the durable Session state, never a projection. */
  readState(sessionId: string): PersistedBinding | undefined;
  /** The model/provider a directory key currently names in this project, if it resolves exactly. */
  describeModel(key: string, cwd: string): { model: string; provider: string } | undefined;
  readProfile(name: string): AutomationProfileView | undefined;
}

function profileNameOf(state: PersistedBinding): string | undefined {
  const choice = state.profileChoice;
  if (choice !== undefined)
    return choice?.kind === "profile" && typeof choice.name === "string" ? choice.name : undefined;
  return typeof state.workspaceProfile === "string" && state.workspaceProfile
    ? state.workspaceProfile
    : undefined;
}

export function sessionBindingFrom(
  state: PersistedBinding,
  describeModel: ResumeTargetDeps["describeModel"],
): ResumeSessionBinding {
  const externalModelKey = persistedExternalRuntimeModelKey({
    ...(typeof state.provider === "string" ? { provider: state.provider } : {}),
    ...(typeof state.model === "string" ? { model: state.model } : {}),
    ...(typeof state.modelConnectionId === "string"
      ? { modelConnectionId: state.modelConnectionId }
      : {}),
  });
  return {
    profileName: profileNameOf(state),
    ...(externalModelKey !== undefined ? { externalModelKey } : {}),
    modelMatches: (key) => {
      if (typeof state.modelConnectionId === "string") return state.modelConnectionId === key;
      if (typeof state.cwd !== "string") return false;
      const named = describeModel(key, state.cwd);
      return Boolean(named && named.model === state.model && named.provider === state.provider);
    },
  };
}

/** Pre-admission target check for a "continue this conversation" task. */
export function automationResumeTarget(
  job: CronJob,
  deps: ResumeTargetDeps = desktopResumeTargetDeps,
): AutomationResumePlan {
  const sessionId = job.resumeSessionId;
  const state = sessionId ? deps.readState(sessionId) : undefined;
  return planAutomationResume(
    job,
    state ? sessionBindingFrom(state, deps.describeModel) : undefined,
    deps.readProfile,
  );
}

export const desktopResumeTargetDeps: ResumeTargetDeps = {
  readState: (sessionId) => {
    if (!isDesktopSessionId(sessionId)) return undefined;
    try {
      return JSON.parse(
        readFileSync(join(sessionsRoot(), sessionId, "state.json"), "utf8"),
      ) as PersistedBinding;
    } catch {
      return undefined;
    }
  },
  describeModel: (key, cwd) => {
    const llm = resolveLLMConfigForTag(new SettingsManager(cwd, "full").get(), "text", key);
    // A silent fallback to another connection is not this key.
    return llm && llm.modelKey === key ? { model: llm.model, provider: llm.provider } : undefined;
  },
  readProfile: readAutomationProfileView,
};
