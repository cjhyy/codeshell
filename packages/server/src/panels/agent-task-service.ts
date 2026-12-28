import { panelExecutionGate, panelExecutionProject } from "./execution-gate.js";
import { randomUUID } from "node:crypto";

export type PanelAgentTaskStatus =
  | "queued"
  | "running"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled";

export type PanelAgentTaskActivityKind = "model" | "tool" | "plan" | "error";
export type PanelAgentTaskActivityStatus = "running" | "completed" | "failed";

export interface PanelAgentTaskActivity {
  kind: PanelAgentTaskActivityKind;
  status: PanelAgentTaskActivityStatus;
  message: string;
  toolName?: string;
  at: number;
}

export interface PanelAgentTaskProgressInput {
  kind: PanelAgentTaskActivityKind;
  status: PanelAgentTaskActivityStatus;
  message: string;
  toolName?: string;
}

export interface PanelAgentTaskView {
  id: string;
  key?: string;
  label: string;
  status: PanelAgentTaskStatus;
  model?: string;
  skill?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  result?: {
    text: string;
    reason?: string;
    usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
  };
  error?: string;
  activity?: PanelAgentTaskActivity[];
}

export interface PanelAgentTaskOwner {
  guestId: number;
  ownerWebContentsId: number;
  appId: string;
  appTitle: string;
  projectPath: string;
  cwd: string;
  bucket: string;
  availableSkills: readonly string[];
  /** The permissions this Panel App was approved for. */
  permissions: readonly string[];
}

export interface PanelAgentTaskStartInput {
  prompt?: unknown;
  label?: unknown;
  key?: unknown;
  model?: unknown;
  skill?: unknown;
  skills?: unknown;
  toolNames?: unknown;
  maxTurns?: unknown;
  maxContextTokens?: unknown;
}

export interface PanelAgentTaskRuntime {
  run(input: {
    taskId: string;
    sessionId: string;
    owner: PanelAgentTaskOwner;
    prompt: string;
    label: string;
    model?: string;
    toolNames: string[];
    skillNames: string[];
    maxTurns: number;
    maxContextTokens: number;
    onProgress: (progress: PanelAgentTaskProgressInput) => void;
  }): Promise<{
    text: string;
    reason?: string;
    error?: string;
    usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
  }>;
  cancel(sessionId: string): Promise<void>;
  close(sessionId: string): Promise<void>;
  rebind(sessionId: string, owner: PanelAgentTaskOwner): void;
}

interface StoredPanelAgentTask extends PanelAgentTaskView {
  sessionId: string;
  owner: PanelAgentTaskOwner;
  prompt: string;
  model?: string;
  toolNames: string[];
  skillNames: string[];
  maxTurns: number;
  maxContextTokens: number;
  cancelRequested: boolean;
}

const MAX_TASKS = 200;
const MAX_PROMPT_CHARS = 20_000;
const MAX_RESULT_CHARS = 64_000;
const MAX_ACTIVITY_ITEMS = 40;
const MAX_ACTIVITY_MESSAGE_CHARS = 500;
const TERMINAL_STATUSES = new Set<PanelAgentTaskStatus>(["completed", "failed", "cancelled"]);
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/;
const TASK_KEY = /^[a-z][a-z0-9_-]{0,63}$/;
/**
 * Every tool a task can get, with the Panel permission that grants it.
 * Scheduling, delegation, arbitrary MCP, workspace switching and other panels
 * are not granted by any.
 */
const TASK_TOOLS = new Map([
  ["Panel", "agent.task"],
  ["Skill", "agent.task"],
  ["Read", "agent.task"],
  ["Glob", "agent.task"],
  ["Grep", "agent.task"],
  ["WebSearch", "agent.task"],
  ["WebFetch", "agent.task"],
  ["Bash", "process"],
  ["BashOutput", "process"],
  ["ListShells", "process"],
  ["KillShell", "process"],
  ["Write", "workspace.write"],
  ["Edit", "workspace.write"],
  ["MultiEdit", "workspace.write"],
]);

function cleanError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error || "Task failed")).slice(0, 1_000);
}

function failureForReason(reason: string | undefined): string {
  switch (reason) {
    case "model_error":
      return "The AI model request failed. Check the selected model and its API credentials.";
    case "prompt_too_long":
      return "The Task prompt exceeded the model context limit.";
    case "max_turns":
      return "The Task reached its turn limit before finishing.";
    case "goal_budget_exhausted":
      return "The Task reached its configured budget before finishing.";
    case "aborted_streaming":
    case "aborted_tools":
      return "The Task was interrupted before finishing.";
    default:
      return reason ? `The Task ended before completion (${reason}).` : "Task failed";
  }
}

function publicTask(task: StoredPanelAgentTask): PanelAgentTaskView {
  return {
    id: task.id,
    ...(task.key ? { key: task.key } : {}),
    label: task.label,
    status: task.status,
    ...(task.model ? { model: task.model } : {}),
    ...(task.skill ? { skill: task.skill } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.completedAt ? { completedAt: task.completedAt } : {}),
    ...(task.result ? { result: structuredClone(task.result) } : {}),
    ...(task.error ? { error: task.error } : {}),
    ...(task.activity?.length ? { activity: structuredClone(task.activity) } : {}),
  };
}

function sameScope(task: StoredPanelAgentTask, owner: PanelAgentTaskOwner): boolean {
  return task.owner.appId === owner.appId && task.owner.projectPath === owner.projectPath;
}

export class PanelAppAgentTaskService {
  private readonly tasks = new Map<string, StoredPanelAgentTask>();

  constructor(
    private readonly runtime: PanelAgentTaskRuntime,
    private readonly emitChanged: (owner: PanelAgentTaskOwner, task: PanelAgentTaskView) => void,
    private readonly now: () => number = Date.now,
    private readonly makeId: () => string = randomUUID,
  ) {}

  start(owner: PanelAgentTaskOwner, raw: PanelAgentTaskStartInput): PanelAgentTaskView {
    const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
    if (!prompt || prompt.length > MAX_PROMPT_CHARS) {
      throw new Error("agent.task.start requires a non-empty prompt up to 20000 characters");
    }
    const label = typeof raw.label === "string" ? raw.label.trim() : "";
    if (!label || label.length > 200) {
      throw new Error("agent.task.start requires a non-empty label up to 200 characters");
    }
    const key = raw.key === undefined ? undefined : String(raw.key);
    if (key !== undefined && !TASK_KEY.test(key)) {
      throw new Error("agent.task.start key must match ^[a-z][a-z0-9_-]{0,63}$");
    }
    const model = raw.model === undefined ? undefined : String(raw.model).trim();
    if (model !== undefined && (!model || model.length > 256 || /[\r\n\0]/.test(model))) {
      throw new Error("agent.task.start model must be a bounded non-empty connection id");
    }
    const skill = raw.skill === undefined ? undefined : String(raw.skill);
    if (skill !== undefined && !owner.availableSkills.includes(skill)) {
      throw new Error(`Task Skill '${skill}' is not bundled with this Panel App`);
    }
    const requestedSkills = raw.skills === undefined ? [] : raw.skills;
    if (
      !Array.isArray(requestedSkills) ||
      requestedSkills.length > 8 ||
      requestedSkills.some(
        (name) => typeof name !== "string" || !owner.availableSkills.includes(name),
      )
    )
      throw new Error("Task Skills must be bundled with this Panel App (at most 8)");
    const skillNames = [...new Set([...(skill ? [skill] : []), ...(requestedSkills as string[])])];
    const requestedTools = raw.toolNames === undefined ? [] : raw.toolNames;
    if (
      !Array.isArray(requestedTools) ||
      requestedTools.length > 32 ||
      requestedTools.some((name) => typeof name !== "string" || !TOOL_NAME.test(name))
    ) {
      throw new Error("agent.task.start toolNames must contain at most 32 valid tool names");
    }
    for (const name of requestedTools as string[]) {
      const permission = TASK_TOOLS.get(name);
      if (!permission) throw new Error(`Task tool '${name}' is unavailable to Panel Apps`);
      if (!owner.permissions.includes(permission))
        throw new Error(`Task tool '${name}' needs the Panel App permission '${permission}'`);
    }
    const maxTurns = raw.maxTurns === undefined ? 8 : Number(raw.maxTurns);
    if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 20) {
      throw new Error("agent.task.start maxTurns must be an integer from 1 to 20");
    }
    const maxContextTokens =
      raw.maxContextTokens === undefined ? 32_768 : Number(raw.maxContextTokens);
    if (
      !Number.isInteger(maxContextTokens) ||
      maxContextTokens < 4_096 ||
      maxContextTokens > 65_536
    ) {
      throw new Error("agent.task.start maxContextTokens must be from 4096 to 65536");
    }

    if (key) {
      const existing = [...this.tasks.values()].find(
        (task) => sameScope(task, owner) && task.key === key && !TERMINAL_STATUSES.has(task.status),
      );
      if (existing) return publicTask(existing);
    }

    const createdAt = this.now();
    const id = `task-${this.makeId()}`;
    const toolNames = [...new Set(requestedTools as string[])];
    if (skillNames.length && !toolNames.includes("Skill")) toolNames.push("Skill");
    const task: StoredPanelAgentTask = {
      id,
      ...(key ? { key } : {}),
      label,
      status: "queued",
      ...(model ? { model } : {}),
      ...(skill ? { skill } : {}),
      createdAt,
      updatedAt: createdAt,
      sessionId: `panel-task-${this.makeId()}`,
      owner: { ...owner, availableSkills: [...owner.availableSkills] },
      prompt,
      toolNames,
      skillNames,
      maxTurns,
      maxContextTokens,
      cancelRequested: false,
      activity: [],
    };
    const release = panelExecutionGate.enter({
      appId: owner.appId,
      projectPath: owner.projectPath,
      holder: { kind: "agent-task", guestId: owner.guestId },
    });
    this.tasks.set(task.id, task);
    this.trimHistory();
    this.emit(task);
    void this.execute(task).finally(release);
    return publicTask(task);
  }

  list(owner: PanelAgentTaskOwner): PanelAgentTaskView[] {
    return [...this.tasks.values()]
      .filter((task) => sameScope(task, owner))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(publicTask);
  }

  get(owner: PanelAgentTaskOwner, id: unknown): PanelAgentTaskView {
    const task = this.scopedTask(owner, id);
    return publicTask(task);
  }

  /** Native Host authority for a currently executing task, never a guest-facing lookup. */
  activeOwner(sessionId: string): PanelAgentTaskOwner | undefined {
    const task = [...this.tasks.values()].find(
      (candidate) => candidate.sessionId === sessionId && candidate.status === "running",
    );
    if (!task || task.cancelRequested) return undefined;
    return { ...task.owner, availableSkills: [...task.owner.availableSkills] };
  }

  async cancel(owner: PanelAgentTaskOwner, id: unknown): Promise<PanelAgentTaskView> {
    const task = this.scopedTask(owner, id);
    if (TERMINAL_STATUSES.has(task.status)) return publicTask(task);
    task.cancelRequested = true;
    task.status = "cancelling";
    task.updatedAt = this.now();
    this.emit(task);
    try {
      await this.runtime.cancel(task.sessionId);
    } catch (error) {
      task.error = cleanError(error);
      task.updatedAt = this.now();
      this.emit(task);
    }
    return publicTask(task);
  }

  rebind(owner: PanelAgentTaskOwner): void {
    for (const task of this.tasks.values()) {
      if (!sameScope(task, owner) || TERMINAL_STATUSES.has(task.status)) continue;
      task.owner = { ...owner, availableSkills: [...owner.availableSkills] };
      this.runtime.rebind(task.sessionId, task.owner);
    }
  }

  /** `projects` limits cancellation to tasks bound to those (canonical) projects. */
  cancelApp(appId: string, projects?: ReadonlySet<string>): void {
    for (const task of this.tasks.values()) {
      if (task.owner.appId !== appId || TERMINAL_STATUSES.has(task.status)) continue;
      if (projects && !projects.has(panelExecutionProject(task.owner.projectPath))) continue;
      task.cancelRequested = true;
      task.status = "cancelling";
      task.updatedAt = this.now();
      this.emit(task);
      void this.runtime.cancel(task.sessionId).catch(() => undefined);
    }
  }

  private async execute(task: StoredPanelAgentTask): Promise<void> {
    task.status = "running";
    task.updatedAt = this.now();
    this.emit(task);
    try {
      const result = await this.runtime.run({
        taskId: task.id,
        sessionId: task.sessionId,
        owner: task.owner,
        prompt: task.prompt,
        label: task.label,
        ...(task.model ? { model: task.model } : {}),
        toolNames: task.toolNames,
        skillNames: task.skillNames,
        maxTurns: task.maxTurns,
        maxContextTokens: task.maxContextTokens,
        onProgress: (progress) => this.recordProgress(task, progress),
      });
      task.result = {
        text: String(result.text || "").slice(0, MAX_RESULT_CHARS),
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
      };
      if (task.cancelRequested) {
        task.status = "cancelled";
      } else if (result.reason && result.reason !== "completed") {
        task.status = "failed";
        // The text of a run that was stopped is what it had written so far, not an error.
        const text = result.reason.startsWith("aborted") ? "" : result.text;
        task.error = cleanError(result.error || text || failureForReason(result.reason));
      } else {
        task.status = "completed";
      }
    } catch (error) {
      task.status = task.cancelRequested ? "cancelled" : "failed";
      task.error = cleanError(error);
    } finally {
      task.updatedAt = this.now();
      task.completedAt = task.updatedAt;
      this.emit(task);
      await this.runtime.close(task.sessionId).catch(() => undefined);
    }
  }

  private scopedTask(owner: PanelAgentTaskOwner, id: unknown): StoredPanelAgentTask {
    if (typeof id !== "string" || !id) throw new Error("agent.task requires a task id");
    const task = this.tasks.get(id);
    if (!task || !sameScope(task, owner)) throw new Error("Task not found for this Panel App");
    return task;
  }

  private emit(task: StoredPanelAgentTask): void {
    try {
      this.emitChanged(task.owner, publicTask(task));
    } catch {
      /* A disconnected viewer must not interrupt execution or cleanup. */
    }
  }

  private recordProgress(task: StoredPanelAgentTask, progress: PanelAgentTaskProgressInput): void {
    if (TERMINAL_STATUSES.has(task.status)) return;
    const message = String(progress.message || "")
      .trim()
      .slice(0, MAX_ACTIVITY_MESSAGE_CHARS);
    if (!message) return;
    const toolName = progress.toolName?.trim().slice(0, 128);
    const previous = task.activity?.at(-1);
    if (
      previous?.kind === progress.kind &&
      previous.status === progress.status &&
      previous.message === message &&
      previous.toolName === toolName
    ) {
      return;
    }
    task.activity ??= [];
    task.activity.push({
      kind: progress.kind,
      status: progress.status,
      message,
      ...(toolName ? { toolName } : {}),
      at: this.now(),
    });
    if (task.activity.length > MAX_ACTIVITY_ITEMS) {
      task.activity.splice(0, task.activity.length - MAX_ACTIVITY_ITEMS);
    }
    task.updatedAt = this.now();
    this.emit(task);
  }

  private trimHistory(): void {
    if (this.tasks.size <= MAX_TASKS) return;
    for (const task of this.tasks.values()) {
      if (!TERMINAL_STATUSES.has(task.status)) continue;
      this.tasks.delete(task.id);
      if (this.tasks.size <= MAX_TASKS) return;
    }
  }
}
