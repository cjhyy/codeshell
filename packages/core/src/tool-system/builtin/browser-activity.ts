import {
  activity,
  browserOperation,
  type BrowserActivity,
} from "../../session/item-fold/browser.js";
import type { BrowserResult } from "../browser-bridge.js";

// Registry creates a distinct context for each execution. A timed-out call,
// another tool with the same name, or a late follower cannot publish into it.
const calls = new WeakMap<object, BrowserActivity>();
export function beginBrowserCall(context: object, name: string, args: Record<string, unknown>) {
  const op = browserOperation(name, args);
  if (op) calls.set(context, activity(op));
  return () => calls.get(context);
}
export function observeBrowserReply(
  ctx: object | undefined,
  reply: Partial<BrowserResult>,
  expectedId?: string,
) {
  const current = ctx && calls.get(ctx);
  if (!ctx || !current) return;
  const { code, download, pendingDownload, takeover } = reply;
  const transfer =
    download ?? (pendingDownload ? { id: pendingDownload, state: "pending" as const } : undefined);
  calls.set(
    ctx,
    activity(
      current.operation,
      {
        ...current,
        ...(code && (!current.failed || code === "NO_PROGRESS") ? { code } : {}),
        ...(takeover && reply.ok !== false && (!expectedId || expectedId === takeover.id)
          ? { takeover }
          : {}),
        ...(transfer && (!expectedId || expectedId === transfer.id)
          ? { downloads: [...(current.downloads ?? []), transfer] }
          : {}),
      },
      reply.ok === false || download?.state === "failed",
    ),
  );
}
