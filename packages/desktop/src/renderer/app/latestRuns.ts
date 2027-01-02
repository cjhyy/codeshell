import type { SessionClient } from "@cjhyy/code-shell-session-client";
import type { SessionTurn } from "@cjhyy/code-shell-core/session-v2";
import type { StreamEventEnvelope } from "../../preload/types";
import { isQuickChatSessionId } from "../quickChatSession";
import { bucketKey, NO_REPO_KEY } from "../transcripts";
import type { WorkbenchDirectory } from "../workbenchDirectory";
import { acceptedTurn } from "./acceptedTurns";
import { parsePanelBucket } from "./appUtils";

/** What showed the end: the open chat's own feed, which reports it as well, a
 * view, or nothing in this window (`missed`). */
export type RunEnd = "feed" | "view" | "missed";
export type RunState = {
  started(bucket: string): void;
  ended(bucket: string, by: RunEnd): void;
};

/**
 * The latest top-level run of each Session that this window's stream started,
 * or that its selected chat showed running. A late terminal of a stopped run
 * must not end its successor.
 *
 * While the window watches a Session, and from the moment it asks to, the Host
 * reports its runs through that view and withholds its stream events. `follow`
 * takes the same boundaries from the view, or a run that ends meanwhile would
 * stay busy for good. A view that closes before it loaded reports nothing:
 * `reconcile` then learns of the end from the Host's directory.
 */
export class LatestRuns {
  private readonly runs = new Map<string, { runId: string; ended?: true }>();
  /** Sessions marked busy because the directory had them running, by no known run. */
  private readonly unnamed = new Set<string>();
  /** The turn that the selected chat showed running since it was selected. */
  private shown?: { sessionId: string; turnId: string };

  private started(sessionId: string, runId: string) {
    this.unnamed.delete(sessionId);
    this.runs.delete(sessionId);
    this.runs.set(sessionId, { runId });
    if (this.runs.size > 256) this.runs.delete(this.runs.keys().next().value!);
  }

  /** The directory shows this Session running, and the caller marks it busy. */
  announced(sessionId: string) {
    const run = this.runs.get(sessionId);
    if (!run || run.ended) this.unnamed.add(sessionId);
  }

  /** Whether this event is not from an earlier run. */
  owns({ sessionId, event }: StreamEventEnvelope): boolean {
    if (!sessionId || !event.runId || ("agentId" in event && event.agentId)) return true;
    if (event.type === "session_started") {
      this.started(sessionId, event.runId);
      return true;
    }
    const latest = this.runs.get(sessionId);
    if (latest && latest.runId !== event.runId) return false;
    if (event.type === "turn_complete" || event.type === "error") {
      // Its end is known. Nothing may end whatever is busy here next for it.
      if (latest) latest.ended = true;
      this.unnamed.delete(sessionId);
    }
    return true;
  }

  /** Takes the run boundaries that `turns`, the newest ones in order, show. The
   * selected chat's own feed follows its turns from the first one it shows
   * running. It cannot tell that a run known here ended before that.
   * False when a message on its way here leaves that open until it is answered. */
  private settle(
    client: SessionClient,
    sessionId: string,
    bucket: string,
    turns: readonly SessionTurn[],
    state: RunState,
    by: RunEnd,
  ): boolean {
    const last = turns.at(-1);
    const current = last?.status === "inProgress" ? last.turnId : undefined;
    const ended = (id: string) =>
      turns.some(({ turnId, status }) => turnId === id && status !== "inProgress");
    const run = this.runs.get(sessionId);
    const accepted = acceptedTurn(bucket);
    const beside = client.selectedSessionId !== sessionId;
    const runOver = !!run && !run.ended && ended(run.runId);
    if (runOver && !accepted && sending(client, sessionId, bucket)) return false;
    // An accepted input is the newer one. Until it is over, nothing else ends this state.
    const over = accepted ? beside && ended(accepted) : runOver && (beside || !current);
    if (over) state.ended(bucket, !beside && this.shown?.turnId === run?.runId ? "feed" : by);
    if (!beside && current) this.shown = { sessionId, turnId: current };
    if (!run) {
      // This turn is shown as busy, also after its chat or panel is left.
      if (current && (!beside || this.unnamed.has(sessionId))) this.started(sessionId, current);
      return true;
    }
    if (!ended(run.runId)) return true;
    run.ended = true;
    // A view can lag behind the stream. Only a turn after the known one is its successor.
    if (!current) return true;
    this.started(sessionId, current);
    state.started(bucket);
    return true;
  }

  follow(
    client: SessionClient,
    bucketOf: (sessionId: string) => string | null,
    state: RunState,
  ): () => void {
    return client.observe(() => {
      if (this.shown?.sessionId !== client.selectedSessionId) this.shown = undefined;
      // Called for every text delta of every watched Session.
      for (const view of client.watched) {
        const sessionId = view.id;
        if (isQuickChatSessionId(sessionId)) continue;
        const bucket = bucketOf(sessionId);
        if (!bucket) continue;
        const turns = view.newestTurns;
        if (turns) this.settle(client, sessionId, bucket, turns, state, "view");
      }
    });
  }

  /**
   * Ends runs whose end reached this window only as an idle directory row. The
   * row names no run and can be older than what the stream or a send's answer
   * already said, so it only starts a check: a known run is over when its own
   * turn is. An unnamed one was marked from this directory, which also ends it.
   */
  reconcile(client: SessionClient, directory: WorkbenchDirectory, state: RunState): () => void {
    let active = true;
    const seen = (sessionId: string): RunEnd =>
      [...client.watched].some(({ id }) => id === sessionId) ? "view" : "missed";
    /** Sessions being read, and whether their row changed again since. */
    const reading = new Map<string, boolean>();
    /** The row that last caused a read, and for which run: once is enough. */
    const checked = new Map<string, { row: object; runId: string }>();
    const check = async (sessionId: string, bucket: string): Promise<void> => {
      if (reading.has(sessionId)) return void reading.set(sessionId, true);
      do {
        reading.set(sessionId, false);
        // Without an answer, the next directory update asks again.
        const turns = await client.readNewestTurns(sessionId).catch(() => undefined);
        if (!active) return;
        if (!turns) {
          checked.delete(sessionId);
          break;
        }
        if (!this.settle(client, sessionId, bucket, turns, state, seen(sessionId)))
          checked.delete(sessionId);
      } while (reading.get(sessionId));
      reading.delete(sessionId);
    };
    const update = () => {
      for (const [project, { sessions }] of Object.entries(directory.snapshot()))
        for (const { id, directory: row } of sessions) {
          if (row?.runState !== "idle" && row?.runState !== "failed") continue;
          const bucket = bucketKey(project === NO_REPO_KEY ? null : project, id);
          const run = this.runs.get(id);
          const runId = acceptedTurn(bucket) ?? (run?.ended ? undefined : run?.runId);
          if (runId) {
            this.unnamed.delete(id);
            const before = checked.get(id);
            if (before?.row === row && before.runId === runId) continue;
            checked.set(id, { row, runId });
            void check(id, bucket);
          } else {
            checked.delete(id);
            if (!this.unnamed.has(id) || sending(client, id, bucket)) continue;
            this.unnamed.delete(id);
            state.ended(bucket, seen(id));
          }
        }
    };
    const stop = directory.subscribe(update);
    return () => {
      active = false;
      stop();
    };
  }
}

/** Whether a message from this window is on its way, which the Host may not show yet. */
function sending(client: SessionClient, sessionId: string, bucket: string): boolean {
  const projectId =
    parsePanelBucket(bucket).projectId ?? window.codeshell.sessionV3?.unassignedProject;
  return (
    !!projectId &&
    client.localInputs(sessionId, projectId).some(({ status }) => status === "sending")
  );
}
