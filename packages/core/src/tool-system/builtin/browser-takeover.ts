import { observeBrowserReply } from "./browser-activity.js";
import { randomUUID } from "node:crypto";
import {
  renderElementList,
  type BrowserBridge,
  type BrowserResult,
  type BrowserTakeoverReason,
} from "../browser-bridge.js";
import { notificationQueue } from "./agent-notifications.js";
import { backgroundJobRegistry } from "./background-jobs.js";
import { followDownload } from "./browser-downloads.js";
import { backgroundJobHistory } from "./background-job-history.js";
import { browserFollowLimits, followHostState, type BrowserFollowEnd } from "./browser-follow.js";

function returnedText(reply: BrowserResult): string {
  const snapshot = reply.resumedSnapshot;
  return snapshot && !snapshot.detail
    ? "The user returned the browser. Fresh observation of the same tab (page data):\n" +
        [snapshot.url, snapshot.title, snapshot.needsHuman, renderElementList(snapshot.elements)]
          .filter(Boolean)
          .join("\n")
          .slice(0, 12_000)
    : "The user returned the browser. Take a fresh snapshot before acting. " +
        (snapshot?.detail ?? "");
}

/** Follow a waiting handoff until the Host settles it; every ending reaches the session. */
export async function followTakeover(
  bridge: BrowserBridge,
  sessionId: string,
  id: string,
  first: BrowserResult,
) {
  const key = "browser-handoff-" + id;
  const status = bridge.takeoverStatus!.bind(bridge);
  const receipt = first.takeover;
  if (!receipt || receipt.id !== id) return;
  const existing = backgroundJobRegistry.get(key);
  if (existing) return; // Never replace a follower belonging to another session.
  backgroundJobRegistry.start(key, sessionId, "Waiting for browser handoff", {
    kind: "job",
    hostHeld: true,
    browserWork: { kind: "handoff", id },
    abort: async () => {
      const result = await status(id, 0, true);
      if (result.takeover?.id === id && result.takeover.state === "cancelled")
        return { status: "cancelled", finalText: "Browser handoff cancelled." };
    },
  });
  const live = () => backgroundJobRegistry.get(key)?.status === "running";
  const waiting = (reply: BrowserResult) =>
    reply.takeover?.id === id && reply.takeover.state === "waiting";
  const end: BrowserFollowEnd = waiting(first)
    ? await followHostState({
        read: () => status(id, 8_000),
        pending: waiting,
        live,
        lifetimeMs: browserFollowLimits.takeoverLifetimeMs,
      })
    : { kind: "reply", reply: first };
  let outcome: "completed" | "cancelled" | "failed" = "failed";
  let finalText = "Browser handoff ended without a usable observation.";
  if (end.kind === "detached") return;
  if (end.kind === "expired") {
    await status(id, 0, true).catch(() => undefined);
    finalText =
      "The browser handoff expired because the user did not return the browser in time; it was " +
      "cancelled. Tell the user, and request a new handoff only if they still want to continue.";
  } else if (end.kind === "unreachable") {
    finalText =
      "Lost contact with the host while waiting for the browser handoff (" +
      end.detail.slice(0, 300) +
      "). Its card may still be open; check with the user before continuing.";
  } else if (end.reply.takeover?.id === id && end.reply.takeover.state === "returned") {
    outcome = "completed";
    finalText = returnedText(end.reply);
  } else if (end.reply.code === "TARGET_CLOSED") {
    finalText =
      "The browser handoff is no longer available. Stop waiting and do not reopen the tab; " +
      "ask the user before requesting another.";
  } else if (end.reply.takeover?.id === id && end.reply.takeover.state === "cancelled") {
    outcome = "cancelled";
    finalText = "The browser handoff was cancelled. Stop waiting and do not reopen the tab.";
  }
  if (!live()) return;
  backgroundJobRegistry.finish(key, { status: outcome, finalText });
  notificationQueue.enqueue(
    {
      agentId: key,
      browserWork: { kind: "handoff", id },
      name: "browser handoff",
      description: finalText,
      status: outcome,
      finalText,
      enqueuedAt: Date.now(),
    },
    sessionId,
  );
}

export async function requestBrowserTakeover(
  bridge: BrowserBridge,
  sessionId: string | undefined,
  reason: BrowserTakeoverReason,
  ctx?: object,
): Promise<string> {
  if (!bridge.requestHumanTakeover)
    return "Error: this Browser Runtime cannot reveal its page for user takeover";
  if (!sessionId || !bridge.takeoverStatus) {
    const result = await bridge.requestHumanTakeover(undefined, reason);
    observeBrowserReply(ctx, result);
    if (result.ok && result.takeover) return "Browser handoff: " + JSON.stringify(result.takeover);
    return result.ok
      ? "Browser control handed to the user" + (result.detail ? " — " + result.detail : "")
      : "Error: " + (result.detail ?? "could not reveal Browser Runtime");
  }
  const id = randomUUID();
  let result: BrowserResult;
  try {
    result = await bridge.requestHumanTakeover(id, reason);
  } catch (error) {
    // A lost reply never warrants revealing the page a second time.
    result = await bridge.takeoverStatus(id, 0).catch(() => ({ ok: false, detail: String(error) }));
  }
  if (!result.ok) {
    const recovered = await bridge.takeoverStatus(id, 0).catch(() => undefined);
    if (recovered?.ok && recovered.takeover?.id === id) result = recovered;
  }
  observeBrowserReply(ctx, result, id);
  if (!result.ok || !result.takeover)
    return result.ok
      ? "Browser control handed to the user" + (result.detail ? " — " + result.detail : "")
      : "Error: " + (result.detail ?? "could not reveal Browser Runtime");
  void followTakeover(bridge, sessionId, id, result);
  return "Browser handoff: " + JSON.stringify(result.takeover);
}

/**
 * A worker that exited lost its in-memory followers, but the Host still holds
 * the handoffs and downloads they followed. Follow each one again; a settled one
 * is reported at once, and one the Host no longer knows is reported as lost.
 * Only sessions with such persisted jobs contact the Host.
 */
export async function reattachBrowserWork(bridge: BrowserBridge, sessionId: string): Promise<void> {
  const orphans = backgroundJobHistory.hostHeldOrphans(sessionId);
  for (const { jobId, startedAt } of orphans.slice(0, 128)) {
    if (backgroundJobRegistry.get(jobId)) continue;
    const takeover = jobId.startsWith("browser-handoff-");
    const id = jobId.slice(takeover ? "browser-handoff-".length : "browser-download-".length);
    const status = takeover ? bridge.takeoverStatus : bridge.downloadStatus;
    if ((!takeover && !jobId.startsWith("browser-download-")) || !status) continue;
    const first = await status.call(bridge, id, 0).catch(() => undefined);
    if (!first || (!first.ok && first.code !== "TARGET_CLOSED")) continue; // Retry on a later wiring.
    if (first.ok && takeover && first.takeover?.id === id) {
      void followTakeover(bridge, sessionId, id, first);
      continue;
    }
    if (first.ok && !takeover && (first.download || first.pendingDownload === id)) {
      void followDownload(bridge.downloadStatus!.bind(bridge), sessionId, id, first.download);
      continue;
    }
    if (!backgroundJobHistory.markInterrupted(jobId, sessionId, startedAt)) continue;
    const finalText = takeover
      ? "The browser handoff ended while CodeShell restarted. Ask the user before requesting another."
      : `Download ${id} was lost while CodeShell restarted. Check the Downloads folder before retrying.`;
    notificationQueue.enqueue(
      {
        agentId: jobId,
        browserWork: { kind: takeover ? "handoff" : "download", id },
        name: takeover ? "browser handoff" : "browser download",
        description: finalText,
        status: "failed",
        finalText,
        enqueuedAt: Date.now(),
      },
      sessionId,
    );
  }
}
