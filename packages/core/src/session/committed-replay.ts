import { lstatSync } from "node:fs";
import { SessionError } from "../exceptions.js";
import type { SessionState } from "../types.js";
import { RunInputAlreadyAccepted, type RunInputCommit } from "./run-input-commit.js";
import type { SessionBundle } from "./session-manager.js";
import { transcriptAuditStamp } from "./transcript-archive-audit.js";
import type { Transcript } from "./transcript.js";

export function admissionReplayStamp(path: string): string | undefined {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile()) return undefined;
    return transcriptAuditStamp(stat);
  } catch {
    return undefined;
  }
}

export type ReplayPredecessor = Pick<
  SessionState,
  "runId" | "turnSeq" | "completedThroughEventId" | "completedSnapshotVersion"
>;

export function needsCommittedReplay(state: ReplayPredecessor): boolean {
  return (
    state.completedThroughEventId !== undefined || state.completedSnapshotVersion !== undefined
  );
}

export function replayUnavailable(
  sessionId: string,
  previousRunId: string | undefined,
  cause: unknown,
) {
  return new SessionError(
    `Session history could not be refreshed for ${sessionId}. Retry the input.`,
    { sessionId, previousRunId, retryable: true, cause },
  );
}

/** Read the actual predecessor while the state lease still fences admissions. */
export function reloadAdmissionReplay(
  sessionId: string,
  admission: RunInputCommit,
  predecessor: ReplayPredecessor,
  resume: (mode: "full" | "after-archive") => SessionBundle,
  clientMessageId?: string,
): SessionBundle {
  try {
    const path = admission.transcript.getFilePath();
    const persistent = admission.transcript.isPersistent();
    const before = persistent ? admissionReplayStamp(path) : undefined;
    if (persistent && !before) throw new Error("Transcript is not an available regular file");
    const mode = admission.replay?.mode ?? "full";
    const replay = resume(mode);
    const { runId, turnSeq, completedThroughEventId } = predecessor;
    if (
      replay.state.runId !== runId ||
      replay.state.turnSeq !== turnSeq ||
      replay.state.completedThroughEventId !== completedThroughEventId ||
      replay.state.completedSnapshotVersion !== predecessor.completedSnapshotVersion
    ) {
      throw new Error("Session predecessor changed during replay");
    }
    if (before && before !== admissionReplayStamp(path)) {
      throw new Error("Transcript changed during replay");
    }
    const boundaryProven =
      completedThroughEventId &&
      replay.transcript.findLastEvent((event) => event.id === completedThroughEventId);
    const audit = verifyArchiveInput(
      replay,
      clientMessageId,
      boundaryProven ? undefined : completedThroughEventId,
    );
    if (needsCommittedReplay(predecessor) && !boundaryProven && !audit?.containsBoundary) {
      throw new Error("Transcript does not contain the committed replay boundary");
    }
    if (clientMessageId && replay.transcript.hasClientMessageId(clientMessageId)) {
      throw new RunInputAlreadyAccepted({
        state: replay.state,
        result: replay.transcript.findRunResultByClientMessageId(clientMessageId),
      });
    }
    return replay;
  } catch (cause) {
    if (cause instanceof RunInputAlreadyAccepted) throw cause;
    throw replayUnavailable(sessionId, predecessor.runId, cause);
  }
}

/** Archive completeness and duplicate receipts are independent of the active model projection. */
export function verifyArchiveInput(
  { state, transcript }: SessionBundle,
  clientMessageId?: string,
  boundary?: string,
) {
  if (!clientMessageId && !boundary) return undefined;
  let audit: ReturnType<Transcript["inspectArchiveAudit"]>;
  try {
    audit = transcript.inspectArchiveAudit({ inputKey: clientMessageId, boundary });
  } catch (cause) {
    throw replayUnavailable(state.sessionId, state.runId, cause);
  }
  if (audit?.accepted) throw new RunInputAlreadyAccepted({ state, result: audit.result });
  return audit;
}
