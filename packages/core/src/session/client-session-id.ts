/** Session ids accepted from a client: bounded, single path segment, no parent token. */
export function isClientSessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    value !== "." &&
    !value.includes("..") &&
    /^[A-Za-z0-9_.-]+$/.test(value)
  );
}

export function assertClientSessionId(value: unknown): asserts value is string {
  if (!isClientSessionId(value)) throw new Error("invalid desktop sessionId");
}
