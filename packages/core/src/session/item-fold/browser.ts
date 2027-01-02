// Data shared by the native producer and the journal fold. No page data, URLs,
// input values, file names or provider-supplied display hints belong here.
// Phones check these names strictly and refuse a whole page over an unknown one:
// a new browser_act action is reported as "act" until every client knows it.
export const browserActions = [
  "click",
  "download",
  "download_status",
  "wait_download",
  "cancel_download",
  "upload",
  "accept_dialog",
  "dismiss_dialog",
  "set_value",
  "type_text",
  "steps",
  "select",
  "press_key",
  "hover",
  "scroll",
  "wait",
  "request_takeover",
  "resume_control",
  "list_tabs",
  "switch_tab",
] as const;
const observations = ["snapshot", "read", "extract", "image", "vision"] as const;
const inspections = ["dom", "console", "network", "performance", "stop"] as const;
export const browserOperations = [
  "navigate",
  "observe",
  "act",
  "inspect",
  ...observations,
  ...inspections,
  ...browserActions,
] as const;
export const browserCodes = [
  "OK",
  "STALE_SNAPSHOT",
  "STALE_CURSOR",
  "TARGET_CLOSED",
  "NO_PROGRESS",
  "NAVIGATION",
  "BLOCKED",
  "NEEDS_HUMAN",
  "TIMEOUT",
  "FAILED",
] as const;
export const takeoverReasons = ["login", "verification", "user-request", "other"] as const;
export const takeoverStates = ["waiting", "returned", "cancelled"] as const;
export const downloadStates = ["pending", "running", "completed", "cancelled", "failed"] as const;
export const receiptPattern = /^[A-Za-z0-9_-]{1,128}$/;
export type BrowserActivity = {
  operation: (typeof browserOperations)[number];
  milestone: boolean;
  code?: (typeof browserCodes)[number];
  failed?: true;
  takeover?: {
    id: string;
    reason: (typeof takeoverReasons)[number];
    state: (typeof takeoverStates)[number];
  };
  downloads?: { id: string; state: (typeof downloadStates)[number] }[];
};
export type BrowserWork = { kind: "download" | "handoff"; id: string };

function choice<T extends readonly string[]>(values: T, value: unknown): value is T[number] {
  return typeof value === "string" && values.includes(value);
}
function validId(id: unknown): id is string {
  return typeof id === "string" && receiptPattern.test(id);
}
export function browserOperation(
  name: string,
  args: Record<string, unknown>,
): BrowserActivity["operation"] | undefined {
  switch (name) {
    case "browser_navigate":
      return "navigate";
    case "browser_act":
      return choice(browserActions, args.action) ? args.action : "act";
    case "browser_observe":
      return choice(observations, args.mode)
        ? args.mode
        : args.mode === undefined
          ? "snapshot"
          : "observe";
    case "browser_inspect":
      return choice(inspections, args.mode) ? args.mode : "inspect";
  }
}

export function activity(
  operation: BrowserActivity["operation"],
  raw?: Partial<BrowserActivity>,
  failure = false,
): BrowserActivity {
  const result: BrowserActivity = {
    operation,
    milestone: ["navigate", "vision", "image", "request_takeover"].includes(operation),
  };
  if (choice(browserCodes, raw?.code)) result.code = raw.code;
  if (failure || raw?.failed === true || result.code === "NO_PROGRESS") result.failed = true;
  const hand = raw?.takeover;
  if (
    validId(hand?.id) &&
    choice(takeoverReasons, hand.reason) &&
    choice(takeoverStates, hand.state)
  )
    result.takeover = { id: hand.id, reason: hand.reason, state: hand.state };
  if (Array.isArray(raw?.downloads)) {
    const entries = new Map<string, (typeof downloadStates)[number]>();
    for (const d of raw.downloads.slice(0, 16))
      if (validId(d?.id) && choice(downloadStates, d.state)) entries.set(d.id, d.state);
    if (entries.size) result.downloads = Array.from(entries, ([id, state]) => ({ id, state }));
  }
  if (result.failed || result.takeover || result.downloads || result.code === "NAVIGATION")
    result.milestone = true;
  return result;
}

export function journalActivity(name: string, raw: BrowserActivity | undefined, failure = false) {
  if (!raw || !choice(browserOperations, raw.operation)) return;
  const op = raw.operation;
  if (browserOperation(name, { mode: op, action: op }) === op) return activity(op, raw, failure);
}

export type BrowserHandoff = {
  reason: (typeof takeoverReasons)[number];
  /** `lost`: nobody gave it up, but its page or computer is gone. */
  state: (typeof takeoverStates)[number] | "lost";
};
/** The handoff a history item records, as any client may show it. */
export function browserHandoff(item: {
  type: string;
  browser?: BrowserActivity;
}): BrowserHandoff | undefined {
  const hand = item.type === "toolCall" ? item.browser?.takeover : undefined;
  if (!hand) return;
  const lost = hand.state === "cancelled" && item.browser!.failed;
  return { reason: hand.reason, state: lost ? "lost" : hand.state };
}
