import type { StreamEvent } from "@cjhyy/code-shell-core/extension";

type Observation = Extract<StreamEvent, { type: "runtime_background_tasks" }>;
type Task = Observation["tasks"][number] & { runId?: string; waitable: boolean };
const limit = 64;

function taskFrom(value: unknown): Task | undefined {
  if (!value || typeof value !== "object") return;
  const row = value as Record<string, unknown>;
  if (
    typeof row.task_id !== "string" ||
    !row.task_id ||
    row.task_id.length > 256 ||
    typeof row.task_type !== "string" ||
    !row.task_type
  )
    return;
  const kind =
    row.task_type === "local_bash" || row.task_type === "shell"
      ? "shell"
      : row.task_type === "local_agent" || row.task_type === "subagent"
        ? "subagent"
        : "other";
  const runId = typeof row.run_id === "string" && row.run_id.length <= 256 ? row.run_id : undefined;
  // A Claude local_bash task has an id and a completion notification.
  // An untyped shell observation does not prove a callback.
  const waitable = kind === "subagent" || row.task_type === "local_bash";
  return { id: row.task_id, kind, runId, waitable };
}

/** Replacement snapshots come from the child CLI. Display text never determines whether to stop a process. */
export class ClaudeBackgroundTasks {
  private tasks: Task[] = [];
  private incomplete = false;
  private snapshotSeen = false;
  private lastDisplay?: string;
  get shellOnly(): boolean {
    return (
      this.snapshotSeen &&
      !this.incomplete &&
      this.tasks.length > 0 &&
      this.tasks.every((task) => task.kind === "shell")
    );
  }
  get hasLiveBackgroundTask(): boolean {
    return this.tasks.some((task) => task.waitable);
  }
  get needsContinuation(): boolean {
    return this.incomplete || this.tasks.some((task) => task.kind !== "shell");
  }
  observe(record: Record<string, unknown>): boolean {
    if (record.ambient === true) return false;
    if (record.subtype === "task_notification" || record.subtype === "task_updated") {
      const patch = record.patch as { status?: unknown } | undefined;
      const notification = record.subtype === "task_notification";
      const status = notification ? record.status : patch?.status;
      if (
        status !== "completed" &&
        status !== "failed" &&
        status !== (notification ? "stopped" : "killed")
      )
        return false;
      // A resumed subagent can reuse its task id. A late notification
      // for its old run must not remove the new one.
      const index = this.tasks.findIndex(
        (task) =>
          task.id === record.task_id &&
          (!task.runId || !record.run_id || task.runId === record.run_id),
      );
      if (index < 0) return false;
      this.tasks.splice(index, 1);
      return true;
    }
    if (record.subtype === "task_started") {
      const task = taskFrom(record);
      if (record.is_backgrounded !== true || !task?.waitable) return false;
      const index = this.tasks.findIndex((row) => row.id === task.id);
      if (index >= 0) {
        const previous = this.tasks[index]!;
        if (!task.runId || (previous.runId && previous.runId >= task.runId)) return false;
        this.tasks[index] = task;
      } else if (this.tasks.length < limit) this.tasks.push(task);
      else this.incomplete = true;
      // An individual start is not the complete shell-only list required for release.
      if (task.kind === "shell") this.snapshotSeen = false;
      return true;
    }
    if (record.subtype !== "background_tasks_changed") return false;
    // An incomplete list is useful for display but cannot authorize early release.
    this.snapshotSeen = true;
    this.tasks = [];
    this.incomplete = !Array.isArray(record.tasks);
    if (Array.isArray(record.tasks)) {
      for (const raw of record.tasks) {
        if (raw?.ambient === true) continue;
        const task = taskFrom(raw);
        if (!task || this.tasks.length >= limit) {
          this.incomplete = true;
          continue;
        }
        const duplicate = this.tasks.find((row) => row.id === task.id);
        if (!duplicate) this.tasks.push(task);
        else if (
          duplicate.kind !== task.kind ||
          duplicate.runId !== task.runId ||
          duplicate.waitable !== task.waitable
        )
          this.incomplete = true;
      }
    }
    return true;
  }
  display(afterResult: boolean): Observation | undefined {
    if (!this.snapshotSeen && !this.tasks.length && !this.lastDisplay) return;
    const observation: Observation = {
      type: "runtime_background_tasks",
      tasks: this.tasks.map(({ id, kind }) => ({ id, kind })),
      hasMore: this.incomplete,
      waiting: afterResult && (this.tasks.length > 0 || this.incomplete),
    };
    const key = JSON.stringify(observation);
    if (this.lastDisplay === key) return;
    this.lastDisplay = key;
    return observation;
  }
}
