import { randomUUID } from "node:crypto";
import {
  checkedTaskObject,
  checkedTaskText,
  isTaskSource,
  TASK_SOURCES,
  type TaskSource,
} from "./task-inbox-types.js";
import { hotTask, type TaskRows } from "./task-projection-rows.js";

type Pending = Map<TaskSource, Set<string> | null>;
export interface TaskRefreshClaim {
  token: string;
  sources: { source: TaskSource; keys: [string, string[]][] | null }[];
}

/** Lives on the Host's storage thread. A held batch and newly arriving dirt
 * have separate lifetimes. Only the owner of the batch may commit observations. */
export class TaskRefreshSchedule {
  private sources?: Set<TaskSource>;
  /** What to watch again once the storage thread has its database back. */
  private suspended?: TaskSource[];
  private pending: Pending = new Map();
  private active?: { token: string; pending: Pending };
  private hot = false;
  private due = false;
  private timer?: NodeJS.Timeout;
  private hotTimer?: NodeJS.Timeout;
  private sweepTimer?: NodeJS.Timeout;
  constructor(private readonly notify: () => void) {}

  mark(source: TaskSource, id?: string) {
    this.dirty(source, id);
    this.schedule();
  }
  private schedule() {
    if (!this.sources || this.active || this.due || this.timer || (!this.pending.size && !this.hot))
      return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.due = true;
      this.notify();
    }, 1000).unref();
  }
  private dirty(source: TaskSource, id?: string) {
    if (!this.sources?.has(source) || this.pending.get(source) === null) return;
    const keys = this.pending.get(source) ?? new Set<string>();
    if (id === undefined || keys.size >= 128) this.pending.set(source, null);
    else this.pending.set(source, keys.add(id));
  }
  private all() {
    for (const source of this.sources ?? []) this.pending.set(source, null);
    this.schedule();
  }
  private configure(value: unknown) {
    if (
      !Array.isArray(value) ||
      value.length > TASK_SOURCES.length ||
      new Set(value).size !== value.length ||
      !value.every(isTaskSource)
    )
      throw Error("Invalid task refresh sources");
    if (
      this.sources &&
      value.length === this.sources.size &&
      value.every((source) => this.sources!.has(source))
    )
      return;
    this.close();
    this.sources = new Set(value);
    this.all();
    this.hotTimer = setInterval(() => {
      this.hot = true;
      this.schedule();
    }, 60_000).unref();
    this.sweepTimer = setInterval(() => this.all(), 600_000).unref();
  }
  private claim(rows: () => TaskRows): TaskRefreshClaim | false {
    if (this.active) return false;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.due = false;
    if (this.hot) {
      for (const { record } of rows().rows())
        if (hotTask(record)) this.dirty(record.source, record.sourceId);
      this.hot = false;
    }
    if (!this.pending.size) return false;
    const pending = this.pending;
    const sources = [...pending].map(([source, ids]) => {
      if (!ids) return { source, keys: null };
      const keys = new Map([...ids].map((id) => [id, [] as string[]]));
      for (const { record } of rows().rows({ source }))
        keys.get(record.sourceId)?.push(record.taskKey);
      return { source, keys: [...keys] };
    });
    const token = randomUUID();
    this.active = { token, pending };
    this.pending = new Map();
    return { token, sources };
  }
  handle(
    payload: unknown,
    rows: () => TaskRows,
    commit: (sources: unknown, sessions: unknown) => unknown,
  ) {
    const data = checkedTaskObject(
      payload,
      new Set(["type", "sources", "source", "id", "token", "sessions"]),
    );
    switch (data.type) {
      case "activate":
        this.configure(data.sources);
        return true;
      case "dirty":
        if (!isTaskSource(data.source)) throw Error("Invalid dirty task source");
        this.dirty(
          data.source,
          data.id === undefined ? undefined : checkedTaskText(data.id, "source id", 1024),
        );
        this.schedule();
        return true;
      case "hot":
        this.hot = true;
        this.schedule();
        return true;
      case "claim":
        this.configure(data.sources);
        return this.claim(rows);
      case "commit":
      case "retry": {
        if (!this.active || data.token !== this.active.token)
          throw Error("Task refresh belongs to an expired Host generation");
        const held = this.active;
        // A failed commit retains its batch until the observer retries or disconnects.
        const result = data.type === "commit" ? commit(data.sources, data.sessions) : true;
        this.active = undefined;
        if (data.type === "retry") {
          for (const [source, ids] of held.pending) {
            if (!ids) this.dirty(source);
            else for (const id of ids) this.dirty(source, id);
          }
        }
        this.schedule();
        return result;
      }
      case "stop":
        this.close();
        return true;
      default:
        throw Error("Unknown task refresh operation");
    }
  }
  suspend() {
    const sources = this.sources ? [...this.sources] : this.suspended;
    this.close();
    this.suspended = sources;
  }
  resume() {
    if (this.suspended) this.configure(this.suspended);
  }
  close() {
    this.suspended = undefined;
    clearTimeout(this.timer);
    clearInterval(this.hotTimer);
    clearInterval(this.sweepTimer);
    this.timer = this.hotTimer = this.sweepTimer = undefined;
    this.sources = undefined;
    this.active = undefined;
    this.pending.clear();
    this.hot = false;
    this.due = false;
  }
}
