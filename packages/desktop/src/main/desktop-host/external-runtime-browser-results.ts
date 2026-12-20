/**
 * Browser takeover is an interactive tool, so an external session's handoff is
 * followed in Main and its ending lands in Main's mailbox. The Host lifecycle
 * that owns the provider only watches its own mailbox; this source lets the
 * session's private authority port move those results across, and nothing else.
 */
import {
  agentNotificationBus,
  backgroundJobRegistry,
  notificationQueue,
} from "@cjhyy/code-shell-core/internal";
import {
  BROWSER_HANDOFF_JOB_PREFIX,
  MAX_FORWARDED_RESULTS,
  MAX_FORWARDED_TEXT,
  type ForwardedBrowserResult,
} from "../../shared/external-runtime-port.js";

type Envelope = ReturnType<typeof notificationQueue.getSnapshot>[number];
type ResultEnvelope = Extract<Envelope, { kind: "result" }>;

/** A handoff job ends once; a job the Host took is never handed over again. */
const MAX_DELIVERED_JOBS = 256;
const delivered = new Set<string>();

export interface ExternalRuntimeResultSource {
  /** Calls `changed` when a result for this session may be ready; returns the unsubscribe. */
  watch(sessionId: string, changed: () => void): () => void;
  /** Reserves this session's results; `restore` returns them if the Host did not take them. */
  take(
    sessionId: string,
  ): { results: ForwardedBrowserResult[]; acknowledge(): void; restore(): number } | undefined;
}

/** Identity comes from the envelope route and Main's own job record for this session. */
function browserHandoffResult(envelope: Envelope, sessionId: string): envelope is ResultEnvelope {
  if (
    envelope.kind !== "result" ||
    envelope.delivery !== "idle-drain" ||
    envelope.to.sessionId !== sessionId ||
    envelope.from.agentId !== envelope.payload.workId ||
    !envelope.payload.workId.startsWith(BROWSER_HANDOFF_JOB_PREFIX)
  )
    return false;
  const job = backgroundJobRegistry.get(envelope.payload.workId);
  return (
    !delivered.has(envelope.payload.workId) &&
    job?.sessionId === sessionId &&
    job.hostHeld === true &&
    job.status !== "running"
  );
}

function toWire(envelope: ResultEnvelope): ForwardedBrowserResult {
  const { workId, status, finalText, description, finishedAt } = envelope.payload;
  return {
    id: envelope.id,
    agentId: workId,
    status,
    finalText: (finalText ?? description).slice(0, MAX_FORWARDED_TEXT),
    enqueuedAt: finishedAt,
  };
}

export const mainBrowserHandoffResults: ExternalRuntimeResultSource = {
  watch: (sessionId, changed) =>
    agentNotificationBus.subscribe((envelope: Envelope) => {
      if (browserHandoffResult(envelope, sessionId)) changed();
    }),
  take(sessionId) {
    const ids = new Set(
      notificationQueue
        .getSnapshot(sessionId)
        .filter((envelope) => browserHandoffResult(envelope, sessionId))
        .slice(0, MAX_FORWARDED_RESULTS)
        .map((envelope) => envelope.id),
    );
    if (!ids.size) return undefined;
    const taken = notificationQueue.drain(sessionId, (envelope) =>
      ids.has(envelope.id),
    ) as ResultEnvelope[];
    if (!taken.length) return undefined;
    let open = true;
    return {
      results: taken.map(toWire),
      acknowledge: () => {
        if (!open) return;
        open = false;
        for (const envelope of taken) delivered.add(envelope.payload.workId);
        while (delivered.size > MAX_DELIVERED_JOBS)
          delivered.delete(delivered.values().next().value as string);
      },
      restore: () => {
        if (!open) return 0;
        open = false;
        return notificationQueue.restoreResults(sessionId, taken);
      },
    };
  },
};
