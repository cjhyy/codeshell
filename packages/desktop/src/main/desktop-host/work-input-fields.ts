import { parseExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import { sessionGoalAction } from "@cjhyy/code-shell-core/session-v2";

/** Fields an ordinary work-session input may carry through session-v2 submitInput. */
const NATIVE_FIELDS: readonly string[] = [
  "task",
  "cwd",
  "projectId",
  "bucket",
  "browserPartition",
  "permissionMode",
  "planMode",
  "workspaceProfile",
  // Three-state Session digital-human choice; the Engine validates its shape.
  "profileChoice",
  "sessionBrief",
  "sessionMessagePlan",
  "botDraft",
  "botReply",
  "sessionMessageTargets",
  "attachments",
  "model",
  // Explicit reasoning effort for `model`; refused downstream when unsupported.
  "effort",
  "displayText",
  "disableGoal",
];
const EXTERNAL_FIELDS: readonly string[] = [
  "text",
  "submissionTarget",
  "attachments",
  "disableGoal",
];

export function isOrdinaryWorkInput(
  channel: "native" | "external" | "work",
  intent: Record<string, unknown>,
): boolean {
  if (channel === "work") {
    const { initialContext, hasGoal, ...fields } = intent;
    return (initialContext === undefined || (typeof initialContext === "string" &&
        initialContext.length <= 512 * 1024 && !draftTarget(intent))) &&
      (hasGoal === undefined || typeof hasGoal === "boolean") &&
      (fields.model === undefined || typeof fields.model === "string") &&
      isOrdinaryWorkInput("native", fields);
  }
  const allowed = channel === "native" ? NATIVE_FIELDS : EXTERNAL_FIELDS;
  const draft = draftTarget(intent);
  if (channel === "external" && (draft || intent.startup !== undefined)) {
    if (intent.submissionTarget !== undefined || !validStartup(intent.startup, !!draft)) return false;
  }
  if (intent.action !== undefined) {
    const action = sessionGoalAction.safeParse(intent.action);
    if (!action.success || intent.disableGoal ||
        (draft && (action.data.kind !== "startGoal" || action.data.expected !== null))) return false;
  }
  return Object.keys(intent).every((key) =>
    key === "action" || (channel === "external" && key === "startup") ||
      (draft && key === "target") || (allowed.includes(key) && !(draft && key === "cwd")),
  );
}

/** Lower an authorized work intent only at the adapter boundary. The
 * original work intent remains the digest used for every receipt lookup. */
export function workRuntimeInput(intent: Record<string, unknown>): {
  channel: "native" | "external";
  input: Record<string, unknown>;
} {
  const { initialContext, hasGoal, ...fields } = intent;
  if (typeof fields.model !== "string" || !parseExternalRuntimeModelKey(fields.model))
    return { channel: "native" as const, input: fields };
  const first = !!draftTarget(fields);
  const { task, model, planMode, permissionMode, sessionBrief, workspaceProfile,
    profileChoice, attachments, target, action, disableGoal } = fields;
  const startup = {
    modelKey: model, hasGoal: hasGoal === true || !!action,
    planMode: permissionMode === "plan" || planMode === true,
    ...(permissionMode !== undefined && {
      permissionMode: permissionMode === "plan" ? "default" : permissionMode,
    }),
    ...(first && !!sessionBrief && { sessionBrief }),
    ...(!!workspaceProfile && { workspaceProfile }),
    ...(!!profileChoice && { profileChoice }),
    ...(initialContext !== undefined && { initialContext }),
  };
  return { channel: "external" as const, input: {
    text: task, startup, ...(!!target && { target }), ...(!!attachments && { attachments }),
    ...(!!action && { action }), ...(!!disableGoal && { disableGoal }),
    ...(fields.effort !== undefined && { effort: fields.effort }),
  } };
}

/** No transport handles, arbitrary cwd or private instructions in a reserved launch. */
function validStartup(value: unknown, first: boolean) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const start = value as Record<string, unknown>;
  if (typeof start.modelKey !== "string" || !start.modelKey.trim() || start.modelKey.length > 512)
    return false;
  return Object.entries(start).every(([field, v]) => {
    switch (field) {
      case "modelKey": return true;
      case "hasGoal":
      case "planMode": return typeof v === "boolean";
      case "permissionMode": return typeof v === "string" &&
        ["default", "acceptEdits", "dontAsk", "bypassPermissions", "auto"].includes(v);
      case "sessionBrief": return first && typeof v === "string" && v.length <= 512 * 1024;
      case "initialContext": return !first && typeof v === "string" && v.length <= 512 * 1024;
      case "workspaceProfile": return typeof v === "string" && v.length <= 512;
      case "profileChoice": return !!v && typeof v === "object" && !Array.isArray(v);
      default: return false;
    }
  });
}

export function draftTarget(input: Record<string, unknown>): string | undefined {
  const target = input.target;
  if (!target || typeof target !== "object" || Array.isArray(target)) return;
  const { kind, draftId } = target as Record<string, unknown>;
  if (
    kind === "draft" &&
    typeof draftId === "string" &&
    draftId &&
    draftId.length <= 128 &&
    Object.keys(target).length === 2
  )
    return draftId;
}
