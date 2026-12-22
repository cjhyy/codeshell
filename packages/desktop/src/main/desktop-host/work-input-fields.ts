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
  const draft = channel === "native" && draftTarget(intent);
  if (intent.action !== undefined) {
    const action = sessionGoalAction.safeParse(intent.action);
    if (!action.success || intent.disableGoal ||
        (draft && (action.data.kind !== "startGoal" || action.data.expected !== null))) return false;
  }
  return Object.keys(intent).every((key) =>
    key === "action" || (draft && key === "target") || (allowed.includes(key) && !(draft && key === "cwd")),
  );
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
