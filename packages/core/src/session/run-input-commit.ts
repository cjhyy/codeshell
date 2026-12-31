import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nanoid } from "nanoid";
import type { SessionState, TranscriptEvent } from "../types.js";
import type { EngineResult } from "../engine/types.js";
import { Transcript } from "./transcript.js";

export interface RunInputCommit {
  transcript: Transcript;
  event: TranscriptEvent;
  summary?: string;
  project?: SessionState["project"];
  sessionBrief?: SessionState["sessionBrief"];
  sessionMessagePlan?: SessionState["sessionMessagePlan"];
  sessionMessageTeamId?: string;
  ownPermission?: SessionState["ownPermission"];
  projectTrusted?: boolean;
  replay?: {
    mode?: "full" | "after-archive";
    refresh(state: SessionState, transcript: Transcript): void;
  };
}

/** Changes published with the accepted input, based on the state that won the claim. */
export function admittedSessionFields(latest: SessionState, admission?: RunInputCommit) {
  return {
    ...(!latest.runId && latest.summary === undefined && admission?.summary !== undefined
      ? { summary: admission.summary }
      : undefined),
    ...(!latest.project && admission?.project ? { project: admission.project } : undefined),
    ...(admission?.sessionBrief ? { sessionBrief: admission.sessionBrief } : undefined),
    ...(!latest.runId && !latest.sessionMessagePlan && admission?.sessionMessagePlan
      ? { sessionMessagePlan: admission.sessionMessagePlan }
      : undefined),
    ...(!latest.runId && !latest.sessionMessageTeamId && admission?.sessionMessageTeamId
      ? { sessionMessageTeamId: admission.sessionMessageTeamId }
      : undefined),
    ...(admission?.ownPermission ? { ownPermission: admission.ownPermission } : undefined),
    ...(admission?.projectTrusted !== undefined
      ? { projectTrusted: admission.projectTrusted ? undefined : (false as const) }
      : undefined),
  };
}

export class RunInputAlreadyAccepted extends Error {
  constructor(readonly audit?: { state: SessionState; result?: EngineResult }) {
    super();
  }
}

export function runInputStagingPath(sessionDir: string): string {
  return join(sessionDir, "run-input.pending.json");
}

/** Stage privately under the state lease. The state CAS decides ownership of this input. */
export function stageRunInput(path: string, event: TranscriptEvent): void {
  const temporary = `${path}.${nanoid(8)}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(event), { flag: "wx", mode: 0o600, flush: true });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Repair a crash after state commit and before transcript publication under the same lease. */
export function recoverRunInput(sessionDir: string, state: SessionState | undefined): void {
  const path = runInputStagingPath(sessionDir);
  if (!existsSync(path)) return;
  const event = JSON.parse(readFileSync(path, "utf-8")) as TranscriptEvent;
  if (state?.runId && state.runId === event.id) {
    if (
      event.type !== "message" ||
      event.data.role !== "user" ||
      (state.clientMessageId || undefined) !== event.data.clientMessageId
    ) {
      throw new Error("Invalid staged run input");
    }
    const transcript = Transcript.loadFromFile(join(sessionDir, "transcript.jsonl"));
    if (!transcript.findLastEvent((existing) => existing.id === event.id)) {
      transcript.appendClaimedInput(event);
    }
    transcript.sync();
  }
  rmSync(path);
}
