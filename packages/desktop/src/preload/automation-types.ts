// Automation summaries and inputs exchanged over the automation:* IPC routes.
export type AutomationPermissionLevel = "read-only" | "workspace-write" | "full";

export interface AutomationSummary {
  id: string;
  name: string;
  schedule: string;
  prompt: string;
  enabled: boolean;
  /** Why the scheduler auto-disabled the job; null when enabled or paused by hand. */
  disabledReason?: string | null;
  cwd: string | null;
  projectId: string | null;
  rootId: string | null;
  timezone: string | null;
  permissionLevel: AutomationPermissionLevel | null;
  /** True when standalone runs get their own isolated browser tools. */
  browser?: boolean;
  lastRun: number | null;
  nextRun: number | null;
  runCount: number;
  createdAt: number;
  /** @deprecated Always null — automation runs as a Session, not a RunManager run. */
  lastRunId: string | null;
  once: boolean;
  resumeSessionId: string | null;
  templateSource: {
    installKey: string;
    templateId: string;
    revision: string;
    pluginVersion?: string;
  } | null;
  /** Saved digital human this task runs as; null = project default behaviour. */
  workspaceProfile?: string | null;
  /** Explicit model key override; null = digital-human preference or default. */
  modelKey?: string | null;
  /** Latest execution checkpoint, for the task list's last-run status. */
  lastExecution?: {
    id: string;
    status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
    startedAt: number;
    finishedAt?: number;
    detail?: string;
  } | null;
}

export interface CreateAutomationInput {
  name: string;
  schedule: string;
  prompt: string;
  cwd?: string;
  projectId?: string | null;
  rootId?: string | null;
  timezone?: string;
  permissionLevel?: AutomationPermissionLevel;
  browser?: boolean;
  resumeSessionId?: string;
  workspaceProfile?: string;
  modelKey?: string;
}

export interface UpdateAutomationInput {
  name?: string;
  prompt?: string;
  schedule?: string;
  timezone?: string;
  cwd?: string;
  projectId?: string | null;
  rootId?: string | null;
  permissionLevel?: AutomationPermissionLevel;
  browser?: boolean;
  resumeSessionId?: string | null;
  /** Omitted keeps the saved value; null clears it. */
  workspaceProfile?: string | null;
  modelKey?: string | null;
}
