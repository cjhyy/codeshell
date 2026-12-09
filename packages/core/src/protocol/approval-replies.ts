/**
 * Error replies for an approval answer the worker cannot apply.
 *
 * Hosts keep their own copy of every pending decision so they can replay it to
 * a phone or a reloaded window. When the worker no longer holds a request (it
 * was already answered, it expired, or its session is gone) the reply carries
 * {@link APPROVAL_NOT_PENDING}, so the host can drop its copy instead of
 * showing a card nobody can answer.
 */
import { ErrorCodes, createErrorResponse, type RpcResponse } from "./types.js";

/** Error data meaning: this worker holds no pending decision for that request. */
export const APPROVAL_NOT_PENDING = { failure: "not_pending" } as const;

export function approvalNotPending(
  id: string | number,
  message: string,
  code: number = ErrorCodes.InvalidParams,
): RpcResponse {
  return createErrorResponse(id, code, message, APPROVAL_NOT_PENDING);
}

/**
 * A strict host answered with a route that does not own the request. Only
 * mark it stale when this worker holds no such request at all: a request that
 * is still waiting under another route must stay pending for its owner.
 */
export function approvalRouteMismatch(id: string | number, stillPending: boolean): RpcResponse {
  const message =
    "Approval response does not match connectionId, sessionId, generation, and requestId";
  return stillPending
    ? createErrorResponse(id, ErrorCodes.InvalidParams, message)
    : approvalNotPending(id, message);
}
