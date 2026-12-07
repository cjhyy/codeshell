export const GATEWAY_EVENT_CONTROL_CHARACTER_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

export function isValidGatewayEventLabel(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Boolean(value.trim()) &&
    value.length <= 256 &&
    !GATEWAY_EVENT_CONTROL_CHARACTER_RE.test(value)
  );
}

export function isValidGatewayEventButton(value: unknown): value is { text: string; url: string } {
  if (
    !isPlainRecord(value) ||
    !hasOnlyKeys(value, ["text", "url"]) ||
    !isValidGatewayEventLabel(value.text) ||
    typeof value.url !== "string" ||
    value.url.length > 2_048
  ) {
    return false;
  }
  try {
    const url = new URL(value.url);
    return (
      (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
    );
  } catch {
    return false;
  }
}

export function validOptionalRouteField(
  value: unknown,
  limit: number,
): value is string | undefined {
  return (
    value === undefined ||
    (typeof value === "string" &&
      value.trim().length > 0 &&
      value.length <= limit &&
      !GATEWAY_EVENT_CONTROL_CHARACTER_RE.test(value))
  );
}

export function isValidGatewayEventTarget(
  value: unknown,
): value is { channel: string; target: string } {
  return (
    isPlainRecord(value) &&
    hasOnlyKeys(value, ["channel", "target", "accountId", "threadId"]) &&
    validOptionalRouteField(value.accountId, 128) &&
    validOptionalRouteField(value.threadId, 256) &&
    typeof value.channel === "string" &&
    /^[a-z0-9_-]{1,64}$/u.test(value.channel) &&
    typeof value.target === "string" &&
    Boolean(value.target.trim()) &&
    value.target.length <= 4_096 &&
    !GATEWAY_EVENT_CONTROL_CHARACTER_RE.test(value.target)
  );
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.every((key) => allowed.includes(key));
}
