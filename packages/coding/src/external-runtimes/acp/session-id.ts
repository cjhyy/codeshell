/** Local Desktop binding contract, in JavaScript string units. */
export function isAcpRuntimeSessionId(id: unknown): id is string {
  return typeof id === "string" && id.length <= 4096 && !id.includes("\0") && !!id.trim();
}

export function requireAcpRuntimeSessionId(id: unknown): string {
  if (!isAcpRuntimeSessionId(id)) {
    throw Object.assign(new Error("ACP session ID cannot be stored in the local runtime binding"), {
      code: "EXTERNAL_RUNTIME_ACP_SESSION_ID_INVALID" as const,
    });
  }
  return id;
}
