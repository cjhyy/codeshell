import type { ExecutionEventQuery } from "./types.js";

export function isExecutionEventQuery(input: unknown): input is ExecutionEventQuery {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some(
      (field) => !["traceId", "sessionId", "withoutSession", "cursor", "limit"].includes(field),
    )
  )
    return false;
  const { traceId, sessionId, withoutSession, cursor, limit } = input as Record<string, unknown>;
  return (
    [traceId, sessionId].every(
      (id) =>
        id === undefined ||
        (typeof id === "string" && id.length > 0 && id.length <= 1024 && !id.includes("\0")),
    ) &&
    (withoutSession === undefined ||
      (typeof withoutSession === "boolean" && !(withoutSession && sessionId !== undefined))) &&
    (cursor === undefined ||
      (typeof cursor === "string" && /^\d{16}-[a-f0-9]{128}$/.test(cursor))) &&
    (limit === undefined ||
      (typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 1 && limit <= 200))
  );
}
