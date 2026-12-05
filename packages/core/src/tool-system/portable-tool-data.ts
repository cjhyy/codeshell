import { MAX_SECRET_REDACTION_DEPTH, redactSecrets } from "../logging/sanitize-messages.js";

export function plainToolRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

/** Reject private keys, cycles, unbounded data and recognizable secrets before transit. */
export function publicToolJson(value: unknown, maxBytes: number): boolean {
  let budget = maxBytes;
  let nodes = 4_096;
  const visit = (entry: unknown, depth: number): boolean => {
    if (depth > MAX_SECRET_REDACTION_DEPTH || --nodes < 0 || budget < 0) return false;
    if (entry === null || typeof entry === "boolean") return true;
    if (typeof entry === "number") return Number.isFinite(entry);
    if (typeof entry === "string") {
      budget -= Buffer.byteLength(entry);
      return budget >= 0;
    }
    if (!entry || typeof entry !== "object") return false;
    if (Array.isArray(entry))
      return entry.length <= 256 && entry.every((item) => visit(item, depth + 1));
    return (
      plainToolRecord(entry) &&
      Object.keys(entry).length <= 128 &&
      Object.entries(entry).every(
        ([key, item]) =>
          !key.startsWith("__") &&
          key !== "constructor" &&
          key !== "prototype" &&
          visit(key, depth + 1) &&
          visit(item, depth + 1),
      )
    );
  };
  if (!visit(value, 0)) return false;
  const encoded = JSON.stringify(value);
  return Buffer.byteLength(encoded) <= maxBytes && JSON.stringify(redactSecrets(value)) === encoded;
}

export const MAX_CLIENT_TOOL_ARG_BYTES = 16_384;
