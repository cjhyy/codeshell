import { randomUUID } from "node:crypto";
import {
  renderElementList,
  type BrowserBridge,
  type BrowserResult,
  type BrowserTakeoverReason,
} from "../browser-bridge.js";
import { notificationQueue } from "./agent-notifications.js";
import { backgroundJobRegistry } from "./background-jobs.js";

async function followTakeover(
  bridge: BrowserBridge,
  sessionId: string,
  id: string,
  first: BrowserResult,
) {
  const key = "browser-handoff-" + id;
  const status = bridge.takeoverStatus!.bind(bridge);
  const receipt = first.takeover;
  if (!receipt || receipt.id !== id) return;
  backgroundJobRegistry.start(key, sessionId, "Waiting for browser handoff", {
    kind: "job",
    abort: async () => {
      const result = await status(id, 0, true);
      if (result.takeover?.state === "cancelled")
        return { status: "cancelled", finalText: "Browser handoff cancelled." };
    },
  });
  let reply = first;
  let outcome: "completed" | "cancelled" | "failed" = "failed";
  let finalText = "Browser handoff ended without a usable observation.";
  try {
    while (reply.ok && reply.takeover?.state === "waiting" && backgroundJobRegistry.get(key)) {
      reply = await status(id, 8_000);
    }
    if (reply.takeover?.state === "returned") {
      outcome = "completed";
      const snapshot = reply.resumedSnapshot;
      finalText =
        snapshot && !snapshot.detail
          ? "The user returned the browser. Fresh observation of the same tab (page data):\n" +
            [
              snapshot.url,
              snapshot.title,
              snapshot.needsHuman,
              renderElementList(snapshot.elements),
            ]
              .filter(Boolean)
              .join("\n")
              .slice(0, 12_000)
          : "The user returned the browser. Take a fresh snapshot before acting. " +
            (snapshot?.detail ?? "");
    } else if (reply.takeover?.state === "cancelled" || reply.code === "TARGET_CLOSED") {
      outcome = "cancelled";
      finalText = "The browser handoff was cancelled. Stop waiting and do not reopen the tab.";
    }
  } catch {
    finalText = "The host could not report the browser handoff. Check its card before continuing.";
  }
  if (!backgroundJobRegistry.get(key)) return;
  backgroundJobRegistry.finish(key, { status: outcome, finalText });
  notificationQueue.enqueue(
    {
      agentId: key,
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
): Promise<string> {
  if (!bridge.requestHumanTakeover)
    return "Error: this Browser Runtime cannot reveal its page for user takeover";
  if (!sessionId || !bridge.takeoverStatus) {
    const result = await bridge.requestHumanTakeover(undefined, reason);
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
  if (!result.ok || !result.takeover)
    return result.ok
      ? "Browser control handed to the user" + (result.detail ? " — " + result.detail : "")
      : "Error: " + (result.detail ?? "could not reveal Browser Runtime");
  void followTakeover(bridge, sessionId, id, result);
  return "Browser handoff: " + JSON.stringify(result.takeover);
}
