/** Presentation only. Transport and permission decisions stay with the Host. */
export interface ApprovalDetails {
  summary: string;
  description: string;
  parameters: string;
  tooLong: boolean;
}

// The paired WebSocket's one MiB payload limit. Count UTF-8 bytes before
// redaction, without requiring a native TextEncoder in React Native.
const LIMIT = 1024 * 1024;
function overLimit(text: string): boolean {
  if (text.length > LIMIT) return true;
  if (text.length * 3 <= LIMIT) return false;
  let bytes = 0;
  for (const c of text) {
    const n = c.codePointAt(0)!;
    bytes += n < 128 ? 1 : n < 2048 ? 2 : n < 65536 ? 3 : 4;
    if (bytes > LIMIT) return true;
  }
  return false;
}

// Use explicit ranges in the phone bundle. Preserve tabs, newlines, joiners
// and emoji variation selectors as in Panel confirmations.
const HIDDEN =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff0-\ufff8\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]|[\u180b-\u180f]|\u034f|\u17b4|\u17b5/gu;
function visible(text: string): string {
  return text.replace(HIDDEN, (c) => "\\u{" + c.codePointAt(0)!.toString(16) + "}");
}

const REDACTED = "[REDACTED]";
const SECRET =
  /(?:^|[._-])(?:api[_-]?key|(?:access|refresh|auth|id|bearer|session)?[_-]?token|password|passwd|(?:client[_-]?)?secret|private[_-]?key|authorization|cookie|aws[_-]?secret[_-]?access[_-]?key|aws[_-]?access[_-]?key[_-]?id)$/i;

/** Mask named fields, URL passwords, command switches and standard token
 * formats. Keep variable names (including env_vars arrays) for review. */
export function approvalText(value: string): string {
  return visible(
    value
      .replace(/(:\/\/)[^\s/@:]+:[^\s/@]+@/g, "$1[REDACTED]@")
      .replace(/([?&](?:[\w-]*token|api[_-]?key|password|secret)=)[^&#\s]*/gi, "$1[REDACTED]")
      .replace(/(\b(?:Authorization|Cookie)\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]")
      .replace(
        /((?:--|\b(?=[\w-]{1,128}[ \t]*[=:]))(?:[\w-]{1,96}[_-])?(?:token|secret|api[_-]?key|password|passwd|private[_-]?key)(?:[ \t]*[=:][ \t]*|[ \t]+))(?:"[^"\n]*"|'[^'\n]*'|[^\s;]+)/gi,
        "$1[REDACTED]",
      )
      .replace(
        /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/g,
        REDACTED,
      ),
  );
}

function mask(this: Record<string, unknown>, key: string, value: unknown): unknown {
  if (SECRET.test(key)) return REDACTED;
  if (
    /^(?:env|environment|env_vars)$/i.test(key) &&
    value &&
    typeof value === "object" &&
    !Array.isArray(value)
  )
    return Object.fromEntries(Object.keys(value).map((name) => [name, REDACTED]));
  if (typeof value !== "string") return value;
  const prev = Array.isArray(this) ? this[Number(key) - 1] : undefined;
  if (typeof prev === "string" && prev.startsWith("--") && SECRET.test(prev)) return REDACTED;
  return approvalText(value);
}

function headline(text: string): string {
  if (text.length <= 160) return text;
  return Array.from(text.slice(0, 160)).slice(0, 80).join("") + "…";
}

export function approvalDetails(input: unknown, description = ""): ApprovalDetails {
  const omitted = { summary: "", description: "", parameters: "", tooLong: true };
  const args = input ?? {};
  try {
    if (overLimit(JSON.stringify({ args, description }))) return omitted;
    const json = JSON.stringify(args, mask);
    if (overLimit(json)) return omitted;
    const safe = JSON.parse(json);
    // Indentation can amplify a deeply nested input. Only pretty-print
    // small shallow objects. Use the same compact wire form otherwise.
    const pretty = json.length < 32_768 && json.split(/[{}[\]]/, 257).length < 257;
    const parameters = visible(pretty ? JSON.stringify(safe, null, 2) : json);
    if (overLimit(parameters)) return omitted;
    let summary = "";
    for (const key of ["command", "file_path", "path", "url", "pattern", "query"]) {
      const value = safe?.[key];
      if (typeof value === "string" && value.length) {
        summary = value;
        break;
      }
    }
    if (typeof safe?.command === "string" && safe.command && Array.isArray(safe.args)) {
      // Preserve argument boundaries. A launcher by itself does not name the package.
      summary = [
        safe.command,
        ...safe.args.slice(0, 5).map((arg: unknown) => JSON.stringify(arg)),
      ].join(" ");
      if (safe.args.length > 5) summary += " …";
    }
    return {
      summary: headline(summary || visible(json)),
      description: approvalText(description),
      parameters,
      tooLong: false,
    };
  } catch {
    // A value that cannot be faithfully displayed cannot be approved here.
    return omitted;
  }
}
