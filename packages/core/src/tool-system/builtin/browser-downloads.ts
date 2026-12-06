import { randomUUID } from "node:crypto";
import type { BrowserBridge, BrowserDownloadReceipt, BrowserResult } from "../browser-bridge.js";
import { notificationQueue } from "./agent-notifications.js";
import { backgroundJobRegistry } from "./background-jobs.js";

export function downloadMessage(receipt: BrowserDownloadReceipt): string {
  if (receipt.state === "completed" && receipt.path) return `Downloaded to ${receipt.path}`;
  const progress = `${receipt.receivedBytes}/${receipt.totalBytes ?? "unknown"} bytes`;
  return `Download ${receipt.id} (${JSON.stringify(receipt.filename)}): ${receipt.state}, ${progress}`;
}

/** Long-poll the owning Host outside the turn. The existing job lifecycle wakes the session. */
async function followDownload(
  status: NonNullable<BrowserBridge["downloadStatus"]>,
  sessionId: string,
  id: string,
  first?: BrowserDownloadReceipt,
): Promise<void> {
  const key = `browser-download-${id}`;
  let receipt = first;
  let eventCount = 0;
  let registered = false;
  let finalText: string;
  let outcome: "completed" | "failed" | "cancelled" = "failed";
  try {
    for (;;) {
      if (registered && !backgroundJobRegistry.get(key)) return; // Session deletion.
      if (receipt) {
        if (!registered) {
          backgroundJobRegistry.start(
            key,
            sessionId,
            `Download ${JSON.stringify(receipt.filename)}`,
            {
              kind: "job",
              abort: async () => {
                const reply = await status(id, 3_000, true);
                const transfer = reply.download;
                if (transfer && transfer.state !== "running")
                  return { status: transfer.state, finalText: downloadMessage(transfer) };
              },
            },
          );
          registered = true;
        }
        finalText = downloadMessage(receipt);
        if (receipt.state !== "running") {
          outcome = receipt.state;
          break;
        }
        backgroundJobRegistry.updateProgress(key, {
          lastActivityAt: Date.now(),
          eventCount: ++eventCount,
          summary: finalText,
        });
      }
      const next = await status(id, 5_000);
      if (!next.ok || (!next.download && next.pendingDownload !== id)) {
        if (next.code === "TARGET_CLOSED") {
          if (registered)
            backgroundJobRegistry.finish(key, { status: "cancelled", finalText: next.detail });
          return;
        }
        finalText = next.detail ?? "Download tracking ended before a final receipt was available.";
        break;
      }
      receipt = next.download;
    }
  } catch (error) {
    finalText = `Could not read the download status: ${String(error)}`;
  }
  if (!registered || !backgroundJobRegistry.get(key)) return;
  backgroundJobRegistry.finish(key, { status: outcome, finalText });
  notificationQueue.enqueue(
    {
      agentId: key,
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
