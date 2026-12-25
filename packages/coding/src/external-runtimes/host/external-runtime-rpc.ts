/** Native adapters supply admitted owner ids and one-shot start scopes. The Host
 * routes only these session and Goal operations over its business server. */
export function externalRuntimeRpcRoute(method: string) {
  switch (method) {
    case "ensure":
    case "ensureContinuation":
    case "lookupSubmission":
    case "prepareSubmission":
    case "send":
    case "interrupt":
    case "stop":
      return "external-runtime/session" as const;
    case "answerRunningGoal":
    case "canResumeGoal":
    case "getGoal":
    case "updateGoal":
    case "deleteGoal":
    case "extendGoal":
    case "yieldGoal":
      return "external-runtime/goal" as const;
    default:
      return undefined;
  }
}

export type ExternalRuntimeRoute = NonNullable<ReturnType<typeof externalRuntimeRpcRoute>>;
export interface ExternalRuntimeRpc {
  connectionId: string;
  method: string;
  args: unknown[];
  scopeId?: string;
}

export type ExternalRuntimeReply<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; message: string; code: string };
export type CallExternalRuntime = (
  route: ExternalRuntimeRoute,
  input: ExternalRuntimeRpc,
  signal: AbortSignal,
) => Promise<ExternalRuntimeReply>;

export const externalRendererMethods = [
  "external/start",
  "external/send",
  "external/answerRunningGoal",
  "external/interrupt",
  "external/yieldGoal",
  "external/stop",
] as const;
// A reserved ordinary input was refused before the recorder or provider took it.
export const EXTERNAL_RUNTIME_GOAL_QUESTION_OPEN = "EXTERNAL_RUNTIME_GOAL_QUESTION_OPEN";
export const EXTERNAL_RUNTIME_TARGET_CHANGED = "EXTERNAL_RUNTIME_TARGET_CHANGED";
export const EXTERNAL_RUNTIME_SUBMISSION_STOPPED = "EXTERNAL_RUNTIME_SUBMISSION_STOPPED";

export function externalTargetChanged() {
  return Object.assign(new Error("External runtime target changed before its queued turn"), {
    code: EXTERNAL_RUNTIME_TARGET_CHANGED,
  });
}
export type ExternalRendererMethod = (typeof externalRendererMethods)[number];
export type ExternalWorkbenchMethod =
  | ExternalRendererMethod
  | "external/available"
  | "external/models";
