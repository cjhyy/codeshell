import type { OutputPublication } from "../../main/desktop-host/stored-output.js";
import type { AudienceOutput, OutputAudiences } from "../../shared/output-audiences.js";

/** Select the destinations as soon as HostOutput commits the frame. Native
 * transports recheck the selected binding before writing to a socket or window. */
export function routeAudienceOutput(
  frames: readonly OutputPublication[],
  audiences: OutputAudiences,
  owner: (sessionId: string) => number | null,
): AudienceOutput[] {
  const deliveries: AudienceOutput[] = [];
  for (const { origin, envelope, line } of frames) {
    const { sessionId, seq, epoch, event } = envelope;
    if (sessionId === audiences.mimiSessionId) {
      for (const { id, revision } of audiences.windows)
        deliveries.push({ target: "mimi", id, revision, envelope });
    }
    const viewers = audiences.viewers;
    if (!viewers?.length) continue;
    if (origin === "worker" && line) {
      const output =
        seq !== undefined && epoch
          ? { type: "stream" as const, sessionId, seq, epoch, event }
          : { type: "raw" as const, line };
      deliveries.push({ target: "mobile", viewers, output });
    } else if (origin === "owned" && seq !== undefined && epoch) {
      const ownerWebContentsId = owner(sessionId);
      if (ownerWebContentsId === null) continue;
      const cursor = (event as { outputCursor?: unknown } | null)?.outputCursor;
      deliveries.push({
        target: "mobile",
        viewers,
        output: {
          type: "owned",
          sessionId,
          seq,
          epoch,
          ownerWebContentsId,
          ...(typeof cursor === "string" && cursor.length <= 2048 && { outputCursor: cursor }),
        },
      });
    }
  }
  return deliveries;
}
