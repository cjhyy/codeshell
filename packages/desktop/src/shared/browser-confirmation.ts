/**
 * What a browser confirmation asks, in a form both processes read.
 *
 * Ordinary browser actions do not ask. An action whose own control says it
 * pays, orders or deletes does, in every permission mode. Main derives this
 * from the page (the control's name, the site); the renderer words it in the
 * user's language, and other clients read the plain `description`.
 */
export interface BrowserConfirmation {
  /** The driver action, e.g. `click`, `type`, `pressKey`. */
  action: string;
  /** The control's own name, when the page snapshot gave one. */
  element?: string;
  /** Host of the page the action runs on. */
  host?: string;
  /** The typed text looks like a card number. The text itself is never carried. */
  secretInput?: true;
}

function shortText(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

/** Validate a presentation that crossed IPC. Undefined when it is not one. */
export function readBrowserConfirmation(value: unknown): BrowserConfirmation | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const action = typeof record.action === "string" ? record.action : "";
  if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(action)) return undefined;
  const element = shortText(record.element, 120);
  const host = shortText(record.host, 255);
  return {
    action,
    ...(element ? { element } : {}),
    ...(host ? { host } : {}),
    ...(record.secretInput === true ? { secretInput: true as const } : {}),
  };
}

/**
 * The plain wording for clients that show `description` as given (phone, web,
 * Mimi's IM prompt). The desktop card words it from the presentation instead.
 */
export function browserConfirmationText(confirmation: BrowserConfirmation): string {
  const where = confirmation.host ? `（${confirmation.host}）` : "";
  return confirmation.secretInput
    ? `浏览器敏感输入：写入形似卡号的内容${where}`
    : `浏览器高后果操作：${confirmation.action}「${confirmation.element ?? ""}」${where}`;
}
