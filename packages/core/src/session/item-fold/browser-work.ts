import type { BrowserActivity, BrowserWork } from "./browser.js";
import { receiptPattern } from "./browser.js";
import type { FoldContext } from "./context.js";
import { foldStateLimits } from "./limits.js";

export type BrowserOwner = { turnId: string; itemId: string; browser: BrowserActivity };
type Terminal = "completed" | "failed" | "cancelled";
export type BrowserSettlement = BrowserWork & { status: Terminal };

function known(c: FoldContext, work: BrowserWork) {
  return c.state.browserSettlements?.find((s) => s.kind === work.kind && s.id === work.id)?.status;
}

/** A wait that was lost, not given up, is a failed cancellation: older clients know both words. */
const settleHandoff = (b: BrowserActivity, status: Terminal) => {
  b.takeover!.state = status === "completed" ? "returned" : "cancelled";
  if (status === "failed") b.failed = true;
};
const pendingDownload = (d: { state: string }) => d.state === "pending" || d.state === "running";
const pending = (b: BrowserActivity) =>
  b.takeover?.state === "waiting" || b.downloads?.some(pendingDownload);

/** A follower can publish before the executor returns. Keep the first terminal
 * fact independently of visible rows, scoped to this Session's checkpoint. */
function settle(c: FoldContext, work: BrowserWork, status: Terminal) {
  const previous = known(c, work);
  if (previous) return previous;
  const settlements = (c.state.browserSettlements ??= []);
  settlements.push({ kind: work.kind, id: work.id, status });
  if (settlements.length > foldStateLimits.settledWork) settlements.shift();

  const remaining: BrowserOwner[] = [];
  for (const owner of c.state.browserOwners ?? []) {
    const { browser } = owner;
    let update: BrowserActivity | undefined;
    if (
      work.kind === "handoff" &&
      browser.takeover?.id === work.id &&
      browser.takeover.state === "waiting"
    ) {
      update = { ...browser, takeover: { ...browser.takeover } };
      settleHandoff(update, status);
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
  return status;
}

export function settleBrowser(
  c: FoldContext,
  work: BrowserWork,
  agentId: string,
  status: Terminal,
) {
  if (
    c.external ||
    (work.kind !== "handoff" && work.kind !== "download") ||
    typeof work.id !== "string" ||
    !receiptPattern.test(work.id) ||
    agentId !== "browser-" + work.kind + "-" + work.id ||
    !["completed", "failed", "cancelled"].includes(status)
  )
    return;
  settle(c, work, status);
}

/** The fold owns this fresh, validated projection. Resolve it before the
 * first item patch so even incremental readers never see a stale wait. */
export function trackBrowser(c: FoldContext, owner: BrowserOwner) {
  const { browser } = owner;
  const hand = browser.takeover;
  if (hand) {
    const work = { kind: "handoff", id: hand.id } as const;
    const status =
      hand.state === "waiting"
        ? known(c, work)
        : settle(
            c,
            work,
            hand.state === "returned" ? "completed" : browser.failed ? "failed" : "cancelled",
          );
    if (status) settleHandoff(browser, status);
  }
  for (const d of browser.downloads ?? []) {
    const work = { kind: "download", id: d.id } as const;
    if (d.state === "pending" || d.state === "running") d.state = known(c, work) ?? d.state;
    else d.state = settle(c, work, d.state);
  }
  if (!pending(browser)) return;
  const owners = (c.state.browserOwners ??= []);
  owners.push(owner);
  if (owners.length > foldStateLimits.settledWork) owners.shift();
}
