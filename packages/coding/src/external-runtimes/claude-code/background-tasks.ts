import type { StreamEvent } from "@cjhyy/code-shell-core/extension";

type Observation = Extract<StreamEvent, { type: "runtime_background_tasks" }>;
type Task = Observation["tasks"][number];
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
  return { id: row.task_id, kind };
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
  get needsContinuation(): boolean {
    return this.incomplete || this.tasks.some((task) => task.kind !== "shell");
  }
  observe(record: Record<string, unknown>): boolean {
    if (record.subtype === "task_started") {
      const task = taskFrom(record);
      if (
        record.is_backgrounded !== true ||
        task?.kind !== "subagent" ||
        this.tasks.some((row) => row.id === task.id)
      )
        return false;
      if (this.tasks.length < limit) this.tasks.push(task);
      else this.incomplete = true;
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
        this.tasks.push(task);
      }
    }
    return true;
  }
  display(afterResult: boolean): Observation | undefined {
    if (!this.snapshotSeen && !this.tasks.length) return;
    const observation: Observation = {
      type: "runtime_background_tasks",
      tasks: [...this.tasks],
      hasMore: this.incomplete,
      waiting: afterResult && (this.tasks.length > 0 || this.incomplete),
    };
    const key = JSON.stringify(observation);
    if (this.lastDisplay === key) return;
    this.lastDisplay = key;
    return observation;
  }
}
