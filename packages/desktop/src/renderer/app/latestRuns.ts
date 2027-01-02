import type { SessionClient } from "@cjhyy/code-shell-session-client";
import type { StreamEventEnvelope } from "../../preload/types";
import { isQuickChatSessionId } from "../quickChatSession";
import { acceptedTurn } from "./acceptedTurns";

/**
 * The latest top-level run of each Session that this window's stream started,
 * or that its selected chat showed running. A late terminal of a stopped run
 * must not end its successor.
 *
 * While the window watches a Session, and from the moment it asks to, the Host
 * reports its runs through that view and withholds its stream events. `follow`
 * takes the same boundaries from the view, or a run that ends meanwhile would
 * stay busy for good.
 */
export class LatestRuns {
  private readonly runs = new Map<string, { runId: string; ended?: true }>();

  private started(sessionId: string, runId: string) {
    this.runs.delete(sessionId);
    this.runs.set(sessionId, { runId });
    if (this.runs.size > 256) this.runs.delete(this.runs.keys().next().value!);
  }

  /** Whether this event is not from an earlier run. */
  owns({ sessionId, event }: StreamEventEnvelope): boolean {
    if (!sessionId || !event.runId || ("agentId" in event && event.agentId)) return true;
    if (event.type === "session_started") {
      this.started(sessionId, event.runId);
      return true;
    }
    const latest = this.runs.get(sessionId);
    if (!latest) return true;
    if (latest.runId !== event.runId) return false;
    // Its end is known. A view must not end whatever is busy here next.
    if (event.type === "turn_complete" || event.type === "error") latest.ended = true;
    return true;
  }

  /** The selected chat's own feed follows its turns from the first one it shows
   * running. It cannot tell that a run known here ended before that. */
  follow(
    client: SessionClient,
    bucketOf: (sessionId: string) => string | null,
    setBusy: (bucket: string, busy: boolean) => void,
  ): () => void {
    return client.observe(() => {
      for (const { state } of client.watched) {
        const sessionId = state.session?.sessionId;
        if (!sessionId || isQuickChatSessionId(sessionId)) continue;
        const bucket = bucketOf(sessionId);
        if (!bucket) continue;
        if (state.syncing || state.phase === "failed" || state.hasNewer) continue;
        const { turns } = state;
        const last = turns.at(-1);
        const current = last?.status === "inProgress" ? last.turnId : undefined;
        const ended = (id: string) =>
          turns.some(({ turnId, status }) => turnId === id && status !== "inProgress");
        const run = this.runs.get(sessionId);
        const accepted = acceptedTurn(bucket);
        const beside = client.selectedSessionId !== sessionId;
        // An accepted input is the newer one. Until it is over, nothing else ends this state.
        const over = accepted
          ? beside && ended(accepted)
          : !!run && !run.ended && ended(run.runId) && (beside || !current);
        if (over) setBusy(bucket, false);
        if (!run) {
          // The selected chat shows this turn as busy, also after it is left.
          if (!beside && current) this.started(sessionId, current);
          continue;
        }
        if (!ended(run.runId)) continue;
        run.ended = true;
        // A view can lag behind the stream. Only a turn after the known one is its successor.
        if (!current) continue;
        this.started(sessionId, current);
        setBusy(bucket, true);
      }
    });
  }
}
