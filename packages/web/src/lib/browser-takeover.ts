import type { BrowserTakeoverReceipt } from "@cjhyy/code-shell-core";

export function validBrowserTakeover(value: unknown): value is BrowserTakeoverReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    Object.keys(item).every((key) => ["id", "reason", "state", "title", "url"].includes(key)) &&
    typeof item.id === "string" &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(item.id) &&
    ["login", "verification", "user-request", "other"].some((reason) => reason === item.reason) &&
    ["waiting", "returned", "cancelled"].some((state) => state === item.state) &&
    typeof item.title === "string" &&
    item.title.length <= 512 &&
    typeof item.url === "string" &&
    item.url.length <= 2048
  );
}

export function readBrowserTakeover(value?: string): BrowserTakeoverReceipt | undefined {
  if (!value?.startsWith("Browser handoff: ") || value.length > 16_384) return;
  try {
    const receipt: unknown = JSON.parse(value.slice("Browser handoff: ".length));
    if (validBrowserTakeover(receipt)) return receipt;
  } catch {
    /* Older hosts return a plain text tool result. */
  }
}

export const takeoverReasons = {
  login: "需要登录",
  verification: "需要人工验证",
  "user-request": "应你的要求",
  other: "需要手动操作",
} as const;
export const takeoverStates = {
  waiting: "等待你操作",
  returned: "已交还",
  cancelled: "已取消",
} as const;
