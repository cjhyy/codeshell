import type {
  PetLongTask,
  PetLongTaskArtifact,
  PetLongTaskPhase,
  PetLongTaskStatus,
} from "./long-task.js";

export function isTerminalTaskStatus(status: PetLongTaskStatus) {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export interface PetLongTaskContext {
  version: 1;
  active: Array<{
    taskId: string;
    objective: string;
    status: PetLongTaskStatus;
    phase: PetLongTaskPhase;
    sessionId: string;
    workspace?: string;
    attempt: number;
    /** When the request was made; orders requests to the same Session. */
    createdAt?: number;
    updatedAt: number;
    summary?: string;
    waitingFor?: string;
    nextAction?: string;
  }>;
  recent: Array<{
    taskId: string;
    objective: string;
    status: "completed" | "failed" | "cancelled";
    sessionId: string;
    workspace?: string;
    createdAt?: number;
    updatedAt: number;
    summary?: string;
    artifacts?: PetLongTaskArtifact[];
  }>;
}

/** Bounded task continuity injected into each Mimi manager turn. */
export function buildPetLongTaskContext(tasks: readonly PetLongTask[]): PetLongTaskContext {
  const sorted = [...tasks].sort((left, right) => right.updatedAt - left.updatedAt);
  const active = sorted
    .filter((task) => !isTerminalTaskStatus(task.status))
    .slice(0, 20)
    .map((task) => ({
      taskId: task.id,
      objective: task.objective.slice(0, 800),
      status: task.status,
      phase: task.phase,
      sessionId: task.sessionId,
      ...(task.workspacePath ? { workspace: task.workspacePath.slice(0, 500) } : {}),
      attempt: task.attempt,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      ...(task.summary ? { summary: task.summary.slice(0, 1_000) } : {}),
      ...(task.waitingFor ? { waitingFor: task.waitingFor.slice(0, 500) } : {}),
      ...(task.nextAction ? { nextAction: task.nextAction.slice(0, 500) } : {}),
    }));
  const recent = sorted
    .filter((task): task is PetLongTask & { status: "completed" | "failed" | "cancelled" } =>
      isTerminalTaskStatus(task.status),
    )
    .slice(0, 10)
    .map((task) => ({
      taskId: task.id,
      objective: task.objective.slice(0, 500),
      status: task.status,
      sessionId: task.sessionId,
      ...(task.workspacePath ? { workspace: task.workspacePath.slice(0, 500) } : {}),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      summary: (
        (task.status === "completed" ? task.resultSummary : undefined) ?? task.summary
      )?.slice(0, 800),
      ...(task.artifacts.some((artifact) => artifact.kind === "file")
        ? {
            artifacts: task.artifacts
              .filter((artifact) => artifact.kind === "file")
              .slice(0, 8)
              .map((artifact) => ({ ...artifact })),
          }
        : {}),
    }));
  return { version: 1, active, recent };
}

export function petLongTaskResumePrompt(task: PetLongTask): string {
  const durableCheckpoint = task.resultSummary ?? task.summary;
  const checkpoint = durableCheckpoint ? `\nLatest durable checkpoint: ${durableCheckpoint}` : "";
  const next = task.nextAction ? `\nExpected next action: ${task.nextAction}` : "";
  return (
    `Resume the existing long-running task. Preserve prior work in this session, inspect the current state, ` +
    `and continue until the original objective is genuinely verified complete.\n\nOriginal objective: ${task.objective}` +
    `${checkpoint}${next}`
  );
}
