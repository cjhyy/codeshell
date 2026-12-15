import {
  parsePetDelegatedTasksQuery,
  type PetDelegatedTasksQuery,
} from "@cjhyy/code-shell-pet/protocol";
import { closureReplyKey } from "./pet-closure-reply-key.js";
import { readBoundedJson, writeOwnerJsonAtomic } from "./bounded-json-store.js";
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
} from "@cjhyy/code-shell-pet";

const MAX_STORED_TASKS = 500;
const MAX_LONG_TASK_FILE_BYTES = 8 * 1024 * 1024;
const MAX_LOADED_TASK_ROWS = 5_000;
const MAX_CLOSURE_REPLIES = 8_192;

interface PetLongTaskFile {
  version: typeof PET_LONG_TASK_SCHEMA_VERSION;
  revision: number;
  observedAt: number;
  tasks: PetLongTask[];
  closureReplies?: string[];
}

function isActive(task: PetLongTask): boolean {
  return task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled";
}

/**
 * Durable, atomic Pet task journal. The materialized task contains a bounded
 * event history; every mutation is persisted before subscribers see it.
 */
export class PetLongTaskStore {
  private readonly tasks = new Map<string, PetLongTask>();
  private closureReplies = new Set<string>();
  private readonly listeners = new Set<(snapshot: PetLongTaskSnapshot) => void>();
  private revision = 0;
  private observedAt = 0;
  private writeQueue = Promise.resolve();
  private mutationQueue = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly now: () => number = Date.now,
    private readonly replaceFile?: (from: string, to: string) => Promise<void>,
  ) {}

  async load(): Promise<void> {
    try {
      const parsed = (await readBoundedJson(this.filePath, MAX_LONG_TASK_FILE_BYTES)) as
        | Partial<PetLongTaskFile>
        | undefined;
      if (!parsed) return;
      if (parsed.version !== PET_LONG_TASK_SCHEMA_VERSION || !Array.isArray(parsed.tasks)) return;
      if (parsed.tasks.length > MAX_LOADED_TASK_ROWS) return;
      this.tasks.clear();
      this.closureReplies = new Set(
        Array.isArray(parsed.closureReplies)
          ? parsed.closureReplies
              .slice(-MAX_CLOSURE_REPLIES)
              .filter((key) => typeof key === "string" && /^[a-f0-9]{64}$/u.test(key))
          : [],
      );
      for (const row of parsed.tasks) {
        const task = parsePetLongTask(row);
        if (task) this.tasks.set(task.id, task);
      }
      this.trim();
      this.revision =
        typeof parsed.revision === "number" && Number.isSafeInteger(parsed.revision)
          ? Math.max(0, parsed.revision)
          : 0;
      this.observedAt = typeof parsed.observedAt === "number" ? parsed.observedAt : this.now();
    } catch {
      // Missing/corrupt task state starts empty. One malformed row never blocks Mimi.
    }
  }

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
      const beforeRevision = this.revision;
      const beforeObservedAt = this.observedAt;
      this.tasks.set(task.id, task);
      try {
        await this.changed();
      } catch (error) {
        this.tasks.delete(task.id);
        this.revision = beforeRevision;
        this.observedAt = beforeObservedAt;
        throw error;
      }
      return { task: structuredClone(task), created: true };
    });
  }

  async transition(taskId: string, transition: PetLongTaskTransition): Promise<PetLongTask> {
    return this.enqueueMutation(async () => {
      const current = this.tasks.get(taskId);
      if (!current) throw new Error(`Unknown Pet long task: ${taskId}`);
      const next = transitionPetLongTask(current, transition);
      if (next === current) return structuredClone(current);
      const beforeRevision = this.revision;
      const beforeObservedAt = this.observedAt;
      this.tasks.set(taskId, next);
      const beforeReplies = this.closureReplies;
      const replyTo = next.closureDecision?.replyTo;
      if (transition.kind === "closure-decided" && replyTo) {
        const key = closureReplyKey(
          replyTo.managerSessionId,
          replyTo.userMessageId,
          next.completionTarget,
        );
        // Mutate a new set so a failed atomic replacement can restore both records.
        this.closureReplies = new Set([...beforeReplies, key].slice(-MAX_CLOSURE_REPLIES));
      }
      try {
        await this.changed();
      } catch (error) {
        this.closureReplies = beforeReplies;
        this.tasks.set(taskId, current);
        this.revision = beforeRevision;
        this.observedAt = beforeObservedAt;
        throw error;
      }
      return structuredClone(next);
    });
  }

  async clearTerminal(): Promise<PetLongTaskSnapshot> {
    return this.enqueueMutation(async () => {
      const removable = [...this.tasks.values()].filter(
        (task) => !isActive(task) && task.closureRecordedAt !== undefined,
      );
      if (removable.length === 0) return this.getSnapshot();
      const beforeRevision = this.revision;
      const beforeObservedAt = this.observedAt;
      for (const task of removable) this.tasks.delete(task.id);
      try {
        await this.changed();
      } catch (error) {
        for (const task of removable) this.tasks.set(task.id, task);
        this.revision = beforeRevision;
        this.observedAt = beforeObservedAt;
        throw error;
      }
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
      const beforeRevision = this.revision;
      const beforeObservedAt = this.observedAt;
      this.tasks.delete(taskId);
      try {
        await this.changed();
      } catch (error) {
        this.tasks.set(taskId, task);
        this.revision = beforeRevision;
        this.observedAt = beforeObservedAt;
        throw error;
      }
      return this.getSnapshot();
    });
  }

  subscribe(listener: (snapshot: PetLongTaskSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  flush(): Promise<void> {
    return Promise.all([this.mutationQueue, this.writeQueue]).then(() => undefined);
  }

  private enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.mutationQueue.then(operation);
    this.mutationQueue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  private async changed(): Promise<void> {
    this.trim();
    this.revision += 1;
    this.observedAt = this.now();
    const snapshot = this.fileSnapshot();
    const persisted = this.writeQueue.then(() => this.persist(snapshot));
    this.writeQueue = persisted.catch(() => undefined);
    await persisted;
    const publicSnapshot = this.getSnapshot();
    for (const listener of this.listeners) listener(publicSnapshot);
  }

  private trim(): void {
    if (this.tasks.size <= MAX_STORED_TASKS) return;
    const active = [...this.tasks.values()]
      .filter(isActive)
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, MAX_STORED_TASKS);
    const terminal = [...this.tasks.values()]
      .filter((task) => !isActive(task))
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, Math.max(0, MAX_STORED_TASKS - active.length));
    this.tasks.clear();
    for (const task of [...active, ...terminal]) this.tasks.set(task.id, task);
  }

  private fileSnapshot(): PetLongTaskFile {
    return {
      version: PET_LONG_TASK_SCHEMA_VERSION,
      revision: this.revision,
      observedAt: this.observedAt,
      ...(this.closureReplies.size > 0 && { closureReplies: [...this.closureReplies] }),
      tasks: [...this.tasks.values()].map((task) => structuredClone(task)),
    };
  }

  private async persist(snapshot: PetLongTaskFile): Promise<void> {
    await writeOwnerJsonAtomic(this.filePath, snapshot, MAX_LONG_TASK_FILE_BYTES, {
      replaceFile: this.replaceFile,
    });
  }
}
