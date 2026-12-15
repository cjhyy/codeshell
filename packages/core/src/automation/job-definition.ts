import { WORKSPACE_PROFILE_NAME_RE } from "../session/profile-choice.js";
import type { CronJob, UpdateJobPatch } from "./scheduler.js";

const MAX_JOB_NAME_CHARS = 512;
const MAX_JOB_SCHEDULE_CHARS = 512;
const MAX_JOB_PROMPT_CHARS = 1024 * 1024;
const MAX_JOB_CWD_CHARS = 32_768;
const MAX_JOB_TIMEZONE_CHARS = 128;
const MAX_JOB_BINDING_ID_CHARS = 512;
const MAX_JOB_MODEL_KEY_CHARS = 512;

export function validateJobFields(input: {
  name?: unknown;
  schedule?: unknown;
  prompt?: unknown;
  cwd?: unknown;
  projectId?: unknown;
  rootId?: unknown;
  resumeSessionId?: unknown;
  timezone?: unknown;
  permissionLevel?: unknown;
  browser?: unknown;
  workspaceProfile?: unknown;
  modelKey?: unknown;
}): void {
  if (
    input.name !== undefined &&
    (typeof input.name !== "string" ||
      !input.name.trim() ||
      input.name.length > MAX_JOB_NAME_CHARS ||
      input.name.includes("\0"))
  ) {
    throw new Error("automation name must be a bounded non-empty string");
  }
  if (
    input.schedule !== undefined &&
    (typeof input.schedule !== "string" ||
      !input.schedule.trim() ||
      input.schedule.length > MAX_JOB_SCHEDULE_CHARS ||
      input.schedule.includes("\0"))
  ) {
    throw new Error("automation schedule must be a bounded non-empty string");
  }
  if (
    input.prompt !== undefined &&
    (typeof input.prompt !== "string" ||
      !input.prompt.trim() ||
      input.prompt.length > MAX_JOB_PROMPT_CHARS ||
      input.prompt.includes("\0"))
  ) {
    throw new Error("automation prompt must be a bounded non-empty string");
  }
  if (
    input.cwd !== undefined &&
    (typeof input.cwd !== "string" ||
      input.cwd.length > MAX_JOB_CWD_CHARS ||
      input.cwd.includes("\0"))
  ) {
    throw new Error("automation cwd must be a bounded string");
  }
  for (const [field, value] of [
    ["projectId", input.projectId],
    ["rootId", input.rootId],
    ["resumeSessionId", input.resumeSessionId],
  ] as const) {
    if (
      value !== undefined &&
      value !== null &&
      (typeof value !== "string" ||
        !value ||
        value.length > MAX_JOB_BINDING_ID_CHARS ||
        value.includes("\0"))
    ) {
      throw new Error(`automation ${field} must be a bounded non-empty string`);
    }
  }
  if (
    input.timezone !== undefined &&
    (typeof input.timezone !== "string" ||
      input.timezone.length > MAX_JOB_TIMEZONE_CHARS ||
      input.timezone.includes("\0"))
  ) {
    throw new Error("automation timezone must be a bounded string");
  }
  if (
    input.permissionLevel !== undefined &&
    input.permissionLevel !== "read-only" &&
    input.permissionLevel !== "workspace-write" &&
    input.permissionLevel !== "full"
  ) {
    throw new Error("invalid automation permission level");
  }
  if (input.browser !== undefined && typeof input.browser !== "boolean") {
    throw new Error("automation browser must be a boolean");
  }
  if (
    input.workspaceProfile !== undefined &&
    input.workspaceProfile !== null &&
    (typeof input.workspaceProfile !== "string" ||
      !WORKSPACE_PROFILE_NAME_RE.test(input.workspaceProfile))
  ) {
    throw new Error("automation workspaceProfile must name a digital human");
  }
  if (
    input.modelKey !== undefined &&
    input.modelKey !== null &&
    (typeof input.modelKey !== "string" ||
      !input.modelKey.trim() ||
      input.modelKey.length > MAX_JOB_MODEL_KEY_CHARS ||
      /[\0-\x1f]/.test(input.modelKey))
  ) {
    throw new Error("automation modelKey must be a bounded model key");
  }
}

/** Apply an update patch in place: omitted fields stay, null clears an optional binding. */
export function applyJobPatch(job: CronJob, patch: UpdateJobPatch): void {
  if (patch.name !== undefined) job.name = patch.name;
  if (patch.prompt !== undefined) job.prompt = patch.prompt;
  if (patch.schedule !== undefined) job.schedule = patch.schedule;
  if (patch.runAt !== undefined) job.runAt = patch.runAt;
  if (patch.missedPolicy !== undefined) job.missedPolicy = patch.missedPolicy;
  if (patch.catchUpUntil !== undefined) job.catchUpUntil = patch.catchUpUntil;
  if (patch.timezone !== undefined) job.timezone = patch.timezone;
  if (patch.cwd !== undefined) job.cwd = patch.cwd;
  for (const field of [
    "projectId",
    "rootId",
    "resumeSessionId",
    "workspaceProfile",
    "modelKey",
  ] as const) {
    const value = patch[field];
    if (value === null) delete job[field];
    else if (value !== undefined) job[field] = value;
  }
  if (patch.permissionLevel !== undefined) job.permissionLevel = patch.permissionLevel;
  if (patch.browser === true) job.browser = true;
  else if (patch.browser === false) delete job.browser;
}

/**
 * Execution target as a definition component. Absent on legacy jobs so their
 * definition, creation and fire-authorization keys stay byte-identical.
 */
export function executionTargetKey(job: Partial<CronJob>): unknown[] {
  return job.workspaceProfile !== undefined || job.modelKey !== undefined
    ? [{ workspaceProfile: job.workspaceProfile ?? null, modelKey: job.modelKey ?? null }]
    : [];
}

/** Definition compared when a creationKey is replayed; a retry must match exactly. */
export function creationDefinition(job: Partial<CronJob>): string {
  return JSON.stringify([
    job.name,
    job.schedule,
    job.runAt ?? null,
    job.missedPolicy ?? "skip",
    job.catchUpUntil ?? null,
    job.prompt,
    job.cwd ?? null,
    job.projectId ?? null,
    job.rootId ?? null,
    job.timezone ?? "UTC",
    job.permissionLevel ?? "read-only",
    job.once === true,
    job.resumeSessionId ?? null,
    job.templateSource?.installKey ?? null,
    job.templateSource?.templateId ?? null,
    job.templateSource?.revision ?? null,
    job.templateSource?.pluginVersion ?? null,
    job.panelSource?.appId ?? null,
    job.panelSource?.revision ?? null,
    ...executionTargetKey(job),
  ]);
}
