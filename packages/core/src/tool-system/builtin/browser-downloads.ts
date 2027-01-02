import { randomUUID } from "node:crypto";
import type { BrowserBridge, BrowserDownloadReceipt, BrowserResult } from "../browser-bridge.js";
import { notificationQueue } from "./agent-notifications.js";
import { backgroundJobRegistry } from "./background-jobs.js";
import { browserFollowLimits, followHostState, type BrowserFollowEnd } from "./browser-follow.js";

export function downloadMessage(receipt: BrowserDownloadReceipt): string {
  if (receipt.state === "completed" && receipt.path) return `Downloaded to ${receipt.path}`;
  const progress = `${receipt.receivedBytes}/${receipt.totalBytes ?? "unknown"} bytes`;
  return `Download ${receipt.id} (${JSON.stringify(receipt.filename)}): ${receipt.state}, ${progress}`;
}

const downloadPending = (id: string) => (reply: BrowserResult) =>
  (reply.download?.id === id && reply.download.state === "running") ||
  (!reply.download && reply.pendingDownload === id);

/**
 * Long-poll the owning Host outside the turn. The existing job lifecycle wakes
 * the session. A job exists only once the Host reports a real transfer.
 */
export async function followDownload(
  status: NonNullable<BrowserBridge["downloadStatus"]>,
  sessionId: string,
  id: string,
  first?: BrowserDownloadReceipt,
): Promise<void> {
  const key = `browser-download-${id}`;
  if (backgroundJobRegistry.get(key)) return; // Already followed here.
  const pending = downloadPending(id);
  let eventCount = 0;
  let registered = false;
  const register = (receipt: BrowserDownloadReceipt) => {
    if (registered) return;
    registered = true;
    backgroundJobRegistry.start(key, sessionId, `Download ${JSON.stringify(receipt.filename)}`, {
      kind: "job",
      hostHeld: true,
      browserWork: { kind: "download", id },
      abort: async () => {
        const reply = await status(id, 3_000, true);
        const transfer = reply.download;
        if (transfer?.id === id && transfer.state !== "running")
          return { status: transfer.state, finalText: downloadMessage(transfer) };
      },
    });
  };
  const track = (receipt: BrowserDownloadReceipt) => {
    register(receipt);
    if (receipt.state === "running")
      backgroundJobRegistry.updateProgress(key, {
        lastActivityAt: Date.now(),
        eventCount: ++eventCount,
        summary: downloadMessage(receipt),
      });
  };
  if (first && first.id !== id) return;
  if (first) track(first);
  const end: BrowserFollowEnd =
    first && first.state !== "running"
      ? { kind: "reply", reply: { ok: true, download: first } }
      : await followHostState({
          read: () => status(id, 5_000),
          pending,
          // Before a transfer exists there is no job to cancel; the Host ends the match window.
          live: () => !registered || backgroundJobRegistry.get(key)?.status === "running",
          lifetimeMs: browserFollowLimits.downloadLifetimeMs,
          onPending: (reply) => reply.download?.id === id && track(reply.download),
        });
  if (end.kind === "detached") return;
  let outcome: "completed" | "failed" | "cancelled" = "failed";
  let finalText: string;
  if (end.kind === "reply") {
    const receipt = end.reply.download;
    if (receipt?.id === id) {
      register(receipt);
      if (receipt.state !== "running") outcome = receipt.state;
      finalText = downloadMessage(receipt);
    } else if (end.reply.code === "TARGET_CLOSED") {
      // No transfer, or the owner released it: nothing to report unless one was tracked.
      if (registered && backgroundJobRegistry.get(key)?.status === "running")
        backgroundJobRegistry.finish(
          key,
          { status: "cancelled", finalText: end.reply.detail },
          true,
        );
      return;
    } else {
      finalText =
        end.reply.detail ?? "Download tracking ended before a final receipt was available.";
    }
  } else if (end.kind === "expired") {
    finalText =
      `Stopped tracking download ${id} after a long time without a final state. It may still be ` +
      "running; check it with browser_act download_status before relying on the file.";
  } else {
    finalText =
      `Lost contact with the host while tracking download ${id} (${end.detail.slice(0, 300)}). ` +
      "Check it with browser_act download_status before relying on the file.";
  }
  if (!registered || backgroundJobRegistry.get(key)?.status !== "running") return;
  backgroundJobRegistry.finish(key, { status: outcome, finalText });
  notificationQueue.enqueue(
    {
      agentId: key,
      browserWork: { kind: "download", id },
      name: "browser download",
      description: finalText,
      status: outcome,
      finalText,
      enqueuedAt: Date.now(),
    },
    sessionId,
  );
}

export async function performDownloadClick(
  bridge: BrowserBridge,
  ref: string,
  explicit: boolean,
  sessionId?: string,
): Promise<BrowserResult> {
  const action = explicit ? bridge.download! : bridge.click;
  if (!bridge.downloadStatus || !sessionId) return action.call(bridge, ref);
  // Preallocate a correlation id so a lost click reply need not lose the transfer or repeat input.
  const id = randomUUID();
  const status = bridge.downloadStatus.bind(bridge);
  let reply: BrowserResult | undefined;
  try {
    reply = await action.call(bridge, ref, id);
    return reply;
  } finally {
    if (reply?.download?.state === "running" || reply?.pendingDownload || !reply?.ok)
      void followDownload(
        status,
        sessionId,
        reply?.download?.id ?? reply?.pendingDownload ?? id,
        reply?.download,
      );
  }
}
