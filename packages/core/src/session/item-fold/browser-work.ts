import type { BrowserActivity, BrowserWork } from "./browser.js";
import { receiptPattern } from "./browser.js";
import type { FoldContext } from "./context.js";
import { foldStateLimits } from "./limits.js";

export type BrowserOwner = { turnId: string; itemId: string; browser: BrowserActivity };

export function settleBrowser(
  c: FoldContext,
  work: BrowserWork,
  status: "completed" | "failed" | "cancelled",
) {
  if (
    c.external ||
    typeof work.id !== "string" ||
    !receiptPattern.test(work.id) ||
    !["completed", "failed", "cancelled"].includes(status)
  )
    return;
  const remaining: BrowserOwner[] = [];
  for (const owner of c.state.browserOwners ?? []) {
    const { browser } = owner;
    let update: BrowserActivity | undefined;
    if (
      work.kind === "handoff" &&
      browser.takeover?.id === work.id &&
      browser.takeover.state === "waiting"
    ) {
      update = {
        ...browser,
        takeover: { ...browser.takeover, state: status === "completed" ? "returned" : "cancelled" },
      };
    } else if (
      work.kind === "download" &&
      browser.downloads?.some((d) => d.id === work.id && pendingDownload(d))
    ) {
      update = {
        ...browser,
        downloads: browser.downloads.map((d) =>
          d.id === work.id && pendingDownload(d) ? { ...d, state: status } : d,
        ),
      };
    }
    if (update) {
      c.patch(owner.turnId, owner.itemId, { browser: update });
      if (pending(update)) remaining.push({ ...owner, browser: update });
    } else remaining.push(owner);
  }
  if (c.state.browserOwners) c.state.browserOwners = remaining;
}

const pendingDownload = (d: { state: string }) => d.state === "pending" || d.state === "running";
const pending = (b: BrowserActivity) =>
  b.takeover?.state === "waiting" || b.downloads?.some(pendingDownload);

export function trackBrowser(c: FoldContext, owner: BrowserOwner) {
  const { browser } = owner;
  for (const d of browser.downloads ?? []) {
    if (d.state !== "pending" && d.state !== "running")
      settleBrowser(c, { kind: "download", id: d.id }, d.state);
  }
  if (!pending(browser)) return;
  const owners = (c.state.browserOwners ??= []);
  owners.push(owner);
  if (owners.length > foldStateLimits.settledWork) owners.shift();
}
