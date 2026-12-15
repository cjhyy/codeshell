import { HostAccessLost, WorkbenchCapabilityMissing } from "./display-state";

export const TASKS_PATH = "/api/v1/mobile-workbench/tasks?limit=100";
export class TasksUnavailable extends Error {}
export const groups = ["waiting", "running", "failed", "interrupted", "done"] as const;
const groupOf = {
  waiting: "waiting",
  paused: "waiting",
  queued: "running",
  running: "running",
  failed: "failed",
  interrupted: "interrupted",
  done: "done",
  cancelled: "done",
} as const;
const kinds = ["shell", "job", "subagent", "delegation", "automation", "other"] as const;
export type Task = {
  id: string;
  kind: (typeof kinds)[number];
  status: keyof typeof groupOf;
  group: (typeof groups)[number];
  sessionId: string;
  sessionTitle?: string;
  sessionTitleTruncated?: boolean;
  ordinal: number;
  attempt?: number;
  createdAt: number;
  updatedAt: number;
  terminalAt?: number;
  stale?: boolean;
};
export type TaskPage = { tasks: Task[]; partial: boolean; truncated: boolean; refreshedAt: number };
const validTime = (n: unknown) =>
  typeof n === "number" && n > 0 && Number.isFinite(new Date(n).getTime());
function invalid(): never {
  throw new Error("Invalid task snapshot");
}

// Project the v1 response. Never keep an unrecognized payload or route by its title.
export function taskPage(value: unknown): TaskPage {
  if (!value || typeof value !== "object") return invalid();
  const { schemaVersion, tasks, partial, truncated, refreshedAt } = value as TaskPage & {
    schemaVersion: number;
  };
  if (
    schemaVersion !== 1 ||
    !Array.isArray(tasks) ||
    tasks.length > 100 ||
    typeof partial !== "boolean" ||
    typeof truncated !== "boolean" ||
    !validTime(refreshedAt)
  )
    return invalid();
  const ids = new Set<string>();
  return {
    partial,
    truncated,
    refreshedAt,
    tasks: tasks.map((row) => {
      if (!row || typeof row !== "object") return invalid();
      const {
        id,
        kind,
        status,
        group,
        sessionId,
        sessionTitle,
        sessionTitleTruncated,
        ordinal,
        attempt,
        createdAt,
        updatedAt,
        terminalAt,
        stale,
      } = row;
      if (
        typeof id !== "string" ||
        !/^t_[A-Za-z0-9_-]{22}$/.test(id) ||
        ids.has(id) ||
        !kinds.includes(kind) ||
        typeof status !== "string" ||
        !groups.includes(group) ||
        groupOf[status] !== group ||
        typeof sessionId !== "string" ||
        !sessionId.trim() ||
        (sessionTitle !== undefined && typeof sessionTitle !== "string") ||
        (sessionTitleTruncated !== undefined && typeof sessionTitleTruncated !== "boolean") ||
        (stale !== undefined && typeof stale !== "boolean") ||
        !Number.isSafeInteger(ordinal) ||
        ordinal < 1 ||
        (attempt !== undefined && (!Number.isSafeInteger(attempt) || attempt < 0)) ||
        !validTime(createdAt) ||
        !validTime(updatedAt) ||
        (terminalAt !== undefined && !validTime(terminalAt))
      )
        return invalid();
      ids.add(id);
      return {
        id,
        kind,
        status,
        group,
        sessionId,
        sessionTitle,
        sessionTitleTruncated,
        ordinal,
        attempt,
        createdAt,
        updatedAt,
        terminalAt,
        stale,
      };
    }),
  };
}

export function verifiedSession(
  task: Task,
  page: TaskPage | undefined,
  visible: readonly { id: string }[],
) {
  return !task.stale &&
    page?.tasks.some((t) => t.id === task.id && !t.stale && t.sessionId === task.sessionId) &&
    visible.filter((s) => s.id === task.sessionId).length === 1
    ? task.sessionId
    : undefined;
}

export type FeedState<T> = {
  value?: T;
  busy?: boolean;
  error?: "missing" | "denied" | "unavailable" | "failed";
};

// One feed per authenticated connection. A late response cannot revive a discarded feed.
export class ActivityFeed<T> {
  private state: FeedState<T> = {};
  private listeners = new Set<() => void>();
  private pending?: Promise<T | undefined>;
  private controller?: AbortController;
  private lastRead?: number;
  constructor(private load: (signal: AbortSignal) => Promise<T>) {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.state;
  private publish(next: FeedState<T>) {
    this.state = next;
    this.listeners.forEach((listener) => listener());
  }
  clear = (denied = false) => {
    this.controller?.abort();
    this.controller = undefined;
    this.pending = undefined;
    this.lastRead = undefined;
    this.publish(denied ? { error: "denied" } : {});
  };
  refresh = (force = true): Promise<T | undefined> => {
    if (this.pending) return this.pending;
    if (
      !force &&
      (this.state.error === "missing" ||
        (this.lastRead !== undefined && Date.now() - this.lastRead < 15000))
    )
      return Promise.resolve(this.state.value);
    const controller = new AbortController();
    this.controller = controller;
    this.publish({ ...this.state, busy: true });
    this.pending = this.load(controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return;
        this.pending = undefined;
        this.lastRead = Date.now();
        this.publish({ value });
        return value;
      },
      (error) => {
        if (controller.signal.aborted) return;
        this.pending = undefined;
        this.lastRead = Date.now();
        if (error instanceof WorkbenchCapabilityMissing) this.publish({ error: "missing" });
        else if (error instanceof HostAccessLost) this.publish({ error: "denied" });
        else if (error instanceof TasksUnavailable) this.publish({ error: "unavailable" });
        else this.publish({ value: this.state.value, error: "failed" });
        return undefined;
      },
    );
    return this.pending;
  };
}
