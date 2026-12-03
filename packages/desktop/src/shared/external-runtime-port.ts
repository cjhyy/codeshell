import type { StreamEvent } from "@cjhyy/code-shell-core";
import type { ExternalMainToolRequest } from "../main/external-runtime-interactive-tools.js";
import type { ExternalRuntimeServiceDeps } from "../main/external-runtime-service-deps.js";

export type ExternalApprovalRequest = Parameters<
  NonNullable<ExternalRuntimeServiceDeps["requestApproval"]>
>[1];
export type ExternalApprovalResult = Awaited<
  ReturnType<NonNullable<ExternalRuntimeServiceDeps["requestApproval"]>>
>;
export type ExternalToolNotice =
  | { id: number; kind: "progress"; event: StreamEvent }
  | { id: number; kind: "question"; question: number; waiting: boolean };

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toolRequest(
  value: unknown,
): value is { id: number; request: ExternalMainToolRequest } {
  if (!record(value) || !Number.isSafeInteger(value.id) || Number(value.id) < 1) return false;
  const req = value.request;
  return (
    record(req) &&
    typeof req.name === "string" &&
    record(req.args) &&
    typeof req.modelSupportsVision === "boolean"
  );
}
