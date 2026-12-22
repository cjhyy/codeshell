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
  channel: "native" | "external",
  intent: Record<string, unknown>,
): boolean {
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
