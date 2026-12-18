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

/** Job ids the browser takeover follower assigns; structured, never derived from page text. */
export const BROWSER_HANDOFF_JOB_PREFIX = "browser-handoff-";
export const MAX_FORWARDED_RESULTS = 16;
export const MAX_FORWARDED_TEXT = 16_000;

/** A Main-owned browser handoff result crossing the session's private authority port. */
export interface ForwardedBrowserResult {
  /** Main's mailbox envelope id: the Host deduplicates replays across port generations. */
  id: string;
  agentId: string;
  status: "completed" | "failed" | "cancelled";
  finalText: string;
  enqueuedAt: number;
}

function forwardedResult(value: unknown): value is ForwardedBrowserResult {
  return (
    record(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    value.id.length <= 128 &&
    typeof value.agentId === "string" &&
    value.agentId.length <= 200 &&
    value.agentId.startsWith(BROWSER_HANDOFF_JOB_PREFIX) &&
    (value.status === "completed" || value.status === "failed" || value.status === "cancelled") &&
    typeof value.finalText === "string" &&
    value.finalText.length <= MAX_FORWARDED_TEXT &&
    typeof value.enqueuedAt === "number" &&
    Number.isFinite(value.enqueuedAt)
  );
}

export function forwardedResults(value: unknown): value is ForwardedBrowserResult[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_FORWARDED_RESULTS &&
    value.every(forwardedResult)
  );
}
