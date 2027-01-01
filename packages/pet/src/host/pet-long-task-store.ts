import {
  parsePetDelegatedTasksQuery,
  type PetDelegatedTasksQuery,
} from "../index.protocol.js";
import { closureReplyKey } from "./pet-closure-reply-key.js";
import {
  StateTooLargeError,
  knownRows,
  readState,
  reportStateTrouble,
  untilLoaded,
  writeOwnerJsonAtomic,
} from "./bounded-json-store.js";
import {
  PET_LONG_TASK_SCHEMA_VERSION,
  createPetLongTask,
  samePetTarget,
  parsePetLongTask,
  transitionPetLongTask,
  type CreatePetLongTaskInput,
  type PetLongTask,
  type PetLongTaskSnapshot,
  type PetLongTaskTransition,
} from "../index.js";
import type { WorkOrderOutcome } from "@cjhyy/code-shell-core/extension/host";

const MAX_STORED_TASKS = 500;
const MAX_LONG_TASK_FILE_BYTES = 8 * 1024 * 1024;
/** New tasks leave this much, so the ones under way can still record how they end. */
const RESERVED_BYTES = 512 * 1024;
/** Cleared beyond the need, so a full file is not cleared again on every write. */
const SPARE_BYTES = 256 * 1024;
/** An unfinished task keeps at least this many of its latest events. */
const KEPT_EVENTS = 12;
const MAX_LOADED_TASK_ROWS = 5_000;
const MAX_CLOSURE_REPLIES = 8_192;

interface PetLongTaskFile {
  version: typeof PET_LONG_TASK_SCHEMA_VERSION;
  revision: number;
  observedAt: number;
  tasks: unknown[];
  closureReplies?: string[];
}

function storedTasks(value: unknown): PetLongTaskFile | undefined {
  const file = value as Partial<PetLongTaskFile> | null;
  return file?.version === PET_LONG_TASK_SCHEMA_VERSION &&
    Array.isArray(file.tasks) &&
    file.tasks.length <= MAX_LOADED_TASK_ROWS
    ? (file as PetLongTaskFile)
    : undefined;
}

function isActive(task: PetLongTask): boolean {
  return task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled";
}

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/**
 * Give up what matters least until `bytes` are free, oldest first: tasks that
 * ended and were reported, old progress notes of the unfinished ones, tasks
 * that ended unreported. An unfinished task is never given up.
 */
function makeRoom(tasks: Map<string, PetLongTask>, bytes: number): void {
  const oldestFirst = [...tasks.values()].sort((left, right) => left.updatedAt - right.updatedAt);
  const ended = oldestFirst.filter((task) => !isActive(task));
  const reported = (task: PetLongTask) => task.closureRecordedAt !== undefined;
  const drop = (task: PetLongTask) => {
    tasks.delete(task.id);
    return bytesOf(task);
  };
  const shorten = (task: PetLongTask) => {
    const recent = task.events.length - KEPT_EVENTS;
    const events = task.events.filter(
      ({ kind }, index) => index >= recent || (kind !== "progress" && kind !== "checkpoint"),
    );
    tasks.set(task.id, { ...task, events });
    return bytesOf(task.events) - bytesOf(events);
  };
  const steps = [
    ...ended.filter(reported).map((task) => () => drop(task)),
    ...oldestFirst.filter(isActive).map((task) => () => shorten(task)),
    ...ended.filter((task) => !reported(task)).map((task) => () => drop(task)),
  ];
  let needed = bytes;
  for (const step of steps) {
    if (needed <= 0) return;
    needed -= step();
  }
}

/**
 * Durable, atomic Pet task journal. The materialized task contains a bounded
 * event history; every mutation is persisted before anyone sees it.
 */
export class PetLongTaskStore {
  private tasks = new Map<string, PetLongTask>();
  /** Rows this build does not understand, written back as they were. */
  private carried: unknown[] = [];
  private closureReplies = new Set<string>();
  private readonly listeners = new Set<(snapshot: PetLongTaskSnapshot) => void>();
  private revision = 0;
  private observedAt = 0;
  private mutationQueue = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly now: () => number = Date.now,
    private readonly replaceFile?: (from: string, to: string) => Promise<void>,
    /** Told of each committed transition, in order. `ended`: how the dispatched run ended. */
    private readonly onTransition?: (
      task: PetLongTask,
      kind: PetLongTaskTransition["kind"],
      ended?: WorkOrderOutcome,
    ) => void,
  ) {}

  /** Every mutation waits for this: what is on disk is never replaced unread. */
  readonly load = untilLoaded(async () => {
    const file = await readState(this.filePath, {
      maxBytes: MAX_LONG_TASK_FILE_BYTES,
      version: PET_LONG_TASK_SCHEMA_VERSION,
      holds: "Mimi's task list",
      parse: storedTasks,
    });
    if (!file) return;
    const { known, carried } = knownRows(file.tasks, parsePetLongTask);
    this.tasks = new Map(known.map((task) => [task.id, task]));
    trim(this.tasks);
    this.carried = carried;
    this.closureReplies = new Set(
      Array.isArray(file.closureReplies)
        ? file.closureReplies
            .slice(-MAX_CLOSURE_REPLIES)
            .filter((key) => typeof key === "string" && /^[a-f0-9]{64}$/u.test(key))
        : [],
    );
    this.revision = Number.isSafeInteger(file.revision) ? Math.max(0, file.revision) : 0;
    this.observedAt = typeof file.observedAt === "number" ? file.observedAt : this.now();
  });

  getSnapshot(): PetLongTaskSnapshot {
    return {
      revision: this.revision,
      observedAt: this.observedAt,
      tasks: [...this.tasks.values()]
        .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
        .map((task) => structuredClone(task)),
    };
  }

  hasClosureReply(key: string): boolean {
    return this.closureReplies.has(key);
  }

  get(taskId: string): PetLongTask | undefined {
    const task = this.tasks.get(taskId);
    return task ? structuredClone(task) : undefined;
  }

  query(input: PetDelegatedTasksQuery) {
    const query = parsePetDelegatedTasksQuery(input);
    if (!query) throw new Error("Invalid delegated task query");
    const keyword = query.query?.toLowerCase();
    const matches = [...this.tasks.values()]
      .filter(
        (task) =>
          (!query.taskId || task.id === query.taskId) &&
          (!query.sessionId || task.sessionId === query.sessionId) &&
          (!query.status || task.status === query.status) &&
          (query.since === undefined || task.updatedAt >= query.since) &&
          (query.until === undefined || task.updatedAt <= query.until) &&
          (!keyword || task.objective.toLowerCase().includes(keyword)),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    return {
      more: matches.length > query.limit,
      tasks: matches.slice(0, query.limit).map((task) => ({
        taskId: task.id,
        sessionId: task.sessionId,
        objective: task.objective.slice(0, 500),
        status: task.status,
        phase: task.phase,
        attempt: task.attempt,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        summary: (
          task.waitingFor ??
          task.lastError ??
          (task.status === "completed" ? task.resultSummary : undefined) ??
          task.summary
        )?.slice(0, 800),
        ...(query.taskId
          ? {
              resultSummary: task.resultSummary?.slice(0, 2000),
              artifacts: task.artifacts
                .filter((item) => item.kind === "file")
                .slice(0, 8)
                .map(({ label, reference }) => ({ label, reference })),
              hasEarlierEvents: task.events.length > 12,
              events: task.events
                .slice(-12)
                .map(({ kind, at, message }) => ({ kind, at, message: message?.slice(0, 300) })),
            }
          : {}),
      })),
    };
  }

  findByOriginClientMessageId(clientMessageId: string): PetLongTask | undefined {
    const task = [...this.tasks.values()].find(
      (candidate) => candidate.originClientMessageId === clientMessageId,
    );
    return task ? structuredClone(task) : undefined;
  }

  /** Identify the work that produced the event even when the same Session has a newer queued task. */
  forObservedRun(
    sessionId: string,
    identity: { clientMessageId?: string; runId?: string; previousRunId?: string },
  ) {
    const rows = [...this.tasks.values()].filter((task) => task.sessionId === sessionId);
    const matching = rows.filter((task) =>
      identity.clientMessageId
        ? task.clientMessageId === identity.clientMessageId
        : (!!identity.runId && task.runId === identity.runId) ||
          (!!identity.previousRunId && task.runId === identity.previousRunId),
    );
    if (matching.length === 1) return structuredClone(matching[0]!);
    if (matching.length > 1) return;
    // Historical watch records have no launch identity. Keep their existing single-task binding.
    return rows.length === 1 ? structuredClone(rows[0]!) : undefined;
  }

  latestForSession(sessionId: string): PetLongTask | undefined {
    const task = [...this.tasks.values()]
      .filter((candidate) => candidate.sessionId === sessionId)
      .sort((left, right) => right.updatedAt - left.updatedAt)[0];
    return task ? structuredClone(task) : undefined;
  }

  activeForSession(sessionId: string): PetLongTask | undefined {
    const task = [...this.tasks.values()]
      .filter((candidate) => candidate.sessionId === sessionId && isActive(candidate))
      .sort((left, right) => right.updatedAt - left.updatedAt)[0];
    return task ? structuredClone(task) : undefined;
  }

  activeTasks(): PetLongTask[] {
    return this.getSnapshot().tasks.filter(isActive);
  }

  async create(input: CreatePetLongTaskInput): Promise<PetLongTask> {
    return (await this.claimCreation(input)).task;
  }

  /** Only the caller that committed the row may submit its initial worker input. */
  async claimCreation(input: CreatePetLongTaskInput): Promise<{ task: PetLongTask; created: boolean }> {
    return this.enqueueMutation(async () => {
      const existing = this.findByOriginClientMessageId(input.originClientMessageId);
      if (existing) {
        if (
          !samePetTarget(existing.executionTarget, input.executionTarget) ||
          existing.executionBackend !== input.executionBackend ||
          (existing.executionTarget && !existing.launchDigest) ||
          (existing.launchDigest && existing.launchDigest !== input.launchDigest)
        )
          throw new Error("The delegation id is already bound to a different request");
        return { task: existing, created: false };
      }
      if ([...this.tasks.values()].filter(isActive).length >= MAX_STORED_TASKS) {
        throw new Error(`Pet long task store is full (${MAX_STORED_TASKS} active tasks)`);
      }
      const task = createPetLongTask(input);
      await this.commit(new Map(this.tasks).set(task.id, task), {
        maxBytes: MAX_LONG_TASK_FILE_BYTES - RESERVED_BYTES,
      });
      return { task: structuredClone(task), created: true };
    });
  }

  /** `ended` is not stored: it says how the run itself ended where the task's own state cannot. */
  async transition(
    taskId: string,
    transition: PetLongTaskTransition,
    ended?: WorkOrderOutcome,
  ): Promise<PetLongTask> {
    return this.enqueueMutation(async () => {
      const current = this.tasks.get(taskId);
      if (!current) throw new Error(`Unknown Pet long task: ${taskId}`);
      const next = transitionPetLongTask(current, transition);
      if (next === current) return structuredClone(current);
      let closureReplies = this.closureReplies;
      const replyTo = next.closureDecision?.replyTo;
      if (transition.kind === "closure-decided" && replyTo) {
        const key = closureReplyKey(
          replyTo.managerSessionId,
          replyTo.userMessageId,
          next.completionTarget,
        );
        closureReplies = new Set([...closureReplies, key].slice(-MAX_CLOSURE_REPLIES));
      }
      await this.commit(new Map(this.tasks).set(taskId, next), { closureReplies });
      this.onTransition?.(next, transition.kind, ended);
      return structuredClone(next);
    });
  }

  async clearTerminal(): Promise<PetLongTaskSnapshot> {
    return this.enqueueMutation(async () => {
      const removable = [...this.tasks.values()].filter(
        (task) => !isActive(task) && task.closureRecordedAt !== undefined,
      );
      if (removable.length === 0) return this.getSnapshot();
      const tasks = new Map(this.tasks);
      for (const task of removable) tasks.delete(task.id);
      await this.commit(tasks);
      return this.getSnapshot();
    });
  }

  async removeTerminal(taskId: string): Promise<PetLongTaskSnapshot> {
    return this.enqueueMutation(async () => {
      const task = this.tasks.get(taskId);
      if (!task) throw new Error(`Unknown Pet long task: ${taskId}`);
      if (isActive(task)) throw new Error("Only ended Pet long tasks can be cleared");
      if (task.closureRecordedAt === undefined) {
        throw new Error("The Pet long task is still finalizing");
      }
      const tasks = new Map(this.tasks);
      tasks.delete(taskId);
      await this.commit(tasks);
      return this.getSnapshot();
    });
  }

  subscribe(listener: (snapshot: PetLongTaskSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  flush(): Promise<void> {
    return this.mutationQueue;
  }

  private enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.mutationQueue.then(() => this.load()).then(operation);
    this.mutationQueue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  /** `tasks` is this call's own copy; a failed write leaves the shown list as it was. */
  private async commit(
    tasks: Map<string, PetLongTask>,
    options: { closureReplies?: Set<string>; maxBytes?: number } = {},
  ): Promise<void> {
    const { closureReplies = this.closureReplies, maxBytes = MAX_LONG_TASK_FILE_BYTES } = options;
    const revision = this.revision + 1;
    const observedAt = this.now();
    const write = () =>
      writeOwnerJsonAtomic(
        this.filePath,
        {
          version: PET_LONG_TASK_SCHEMA_VERSION,
          revision,
          observedAt,
          ...(closureReplies.size > 0 && { closureReplies: [...closureReplies] }),
          tasks: [...this.carried, ...tasks.values()],
        } satisfies PetLongTaskFile,
        maxBytes,
        { replaceFile: this.replaceFile },
      );
    trim(tasks);
    try {
      await write();
    } catch (error) {
      if (!(error instanceof StateTooLargeError)) throw error;
      makeRoom(tasks, error.excessBytes + SPARE_BYTES);
      await write().catch((again: unknown) => {
        throw again instanceof StateTooLargeError ? this.full(tasks) : again;
      });
    }
    this.tasks = tasks;
    this.closureReplies = closureReplies;
    this.revision = revision;
    this.observedAt = observedAt;
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  private full(tasks: ReadonlyMap<string, PetLongTask>): Error {
    const error = new Error(
      `Mimi's task list is full: ${tasks.size} tasks have not ended. ` +
        "Cancel the ones no longer needed, then try again.",
    );
    reportStateTrouble({ file: this.filePath, kind: "full" }, error);
    return error;
  }
}

/** Every active task stays; the latest ended ones fill what is left of the limit. */
function trim(tasks: Map<string, PetLongTask>): void {
  if (tasks.size <= MAX_STORED_TASKS) return;
  const latestFirst = [...tasks.values()].sort((left, right) => right.updatedAt - left.updatedAt);
  const active = latestFirst.filter(isActive);
  const kept = [
    ...active,
    ...latestFirst
      .filter((task) => !isActive(task))
      .slice(0, Math.max(0, MAX_STORED_TASKS - active.length)),
  ];
  tasks.clear();
  for (const task of kept) tasks.set(task.id, task);
}
