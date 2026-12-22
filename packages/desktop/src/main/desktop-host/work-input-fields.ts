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
  return Object.keys(intent).every((key) =>
    draft && key === "target" ? true : allowed.includes(key) && !(draft && key === "cwd"),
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
