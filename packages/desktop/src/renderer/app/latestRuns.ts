import type { SessionClient } from "@cjhyy/code-shell-session-client";
import type { StreamEventEnvelope } from "../../preload/types";
import { isQuickChatSessionId } from "../quickChatSession";
import { acceptedTurn } from "./acceptedTurns";

/**
 * The latest top-level run that this window's stream started in each Session.
 * A late terminal of a stopped run must not end its successor.
 *
 * While the window watches a Session, the Host reports its runs through that
 * view and withholds its stream events. `follow` takes the same boundaries
 * from the view, or a run that ends meanwhile would stay busy for good.
 */
export class LatestRuns {
  private readonly runs = new Map<string, { runId: string; ended?: true }>();

  /** Whether this event is not from an earlier run. */
  owns({ sessionId, event }: StreamEventEnvelope): boolean {
    if (!sessionId || !event.runId || ("agentId" in event && event.agentId)) return true;
    if (event.type === "session_started") {
      this.runs.delete(sessionId);
      this.runs.set(sessionId, { runId: event.runId });
      if (this.runs.size > 256) this.runs.delete(this.runs.keys().next().value!);
      return true;
    }
    const latest = this.runs.get(sessionId);
    return !latest || latest.runId === event.runId;
  }

  /** The selected chat's own feed keeps its busy state. Here it only names its latest run. */
  follow(
    client: SessionClient,
    bucketOf: (sessionId: string) => string | undefined,
    setBusy: (bucket: string, busy: boolean) => void,
  ): () => void {
    return client.observe(() => {
      for (const { state } of client.watched) {
        const sessionId = state.session?.sessionId;
        const bucket = sessionId && bucketOf(sessionId);
        if (!bucket || isQuickChatSessionId(sessionId)) continue;
        if (state.syncing || state.phase === "failed" || state.hasNewer) continue;
        const { turns } = state;
        const last = turns.at(-1);
        const ended = (id: string) =>
          turns.some(({ turnId, status }) => turnId === id && status !== "inProgress");
        const run = this.runs.get(sessionId);
        const accepted = acceptedTurn(bucket);
        const beside = client.selectedSessionId !== sessionId;
        // An accepted input is the newer one. Until it is over, nothing else ends this state.
        const over = accepted ? ended(accepted) : !!run && !run.ended && ended(run.runId);
        if (beside && over) setBusy(bucket, false);
        if (!run || !ended(run.runId)) continue;
        run.ended = true;
        // A view can lag behind the stream. Only a turn after the known one is its successor.
        if (last?.status !== "inProgress") continue;
        this.runs.set(sessionId, { runId: last.turnId });
        if (beside) setBusy(bucket, true);
      }
    });
  }
}
