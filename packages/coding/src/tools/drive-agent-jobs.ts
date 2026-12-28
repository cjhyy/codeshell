import {
  backgroundJobRegistry,
  normalizeCwdPath,
  notificationQueue,
  type BackgroundJobEntry,
  type ToolContext,
  type ToolDefinition,
} from "@cjhyy/code-shell-core/extension";
import { existsSync } from "node:fs";
import {
  describeIgnoredFiles,
  inspectWorktreeChanges,
  removeWorktree,
  unlockWorktree,
} from "../git/worktree.js";
import { isPathInside } from "./drive-agent-paths.js";
import { driveWorktree } from "./drive-agent-work-events.js";

export interface ForegroundDriveLease {
  leaseId: string;
  cwd: string;
  writable: boolean;
  effectiveWorkspaceRoot: string;
  workspaceRoot: string;
  label: string;
}

/** Foreground runs are not background jobs until the handoff deadline. Keep
 * them visible to conflict detection during that window so another session
 * cannot launch a writer into the same workspace. */
export const foregroundDriveLeases = new Map<string, ForegroundDriveLease>();

/** DriveAgentJobs: list, inspect, cancel and clean up DriveAgent jobs. */
export function isDriveAgentJob(job: BackgroundJobEntry): boolean {
  return job.kind === "drive-agent" || job.description.startsWith("DriveAgent(");
}

function changedFilesSummary(job: BackgroundJobEntry): string {
  const files = job.changedFiles ?? [];
  if (files.length === 0) return "unknown";
  if (files.length <= 4) return files.join(",");
  return `${files.slice(0, 4).join(",")} (+${files.length - 4} more)`;
}

function jobDurationSeconds(job: BackgroundJobEntry): string {
  const end = job.finishedAt ?? Date.now();
  return `${Math.max(0, (end - job.startedAt) / 1000).toFixed(1)}s`;
}

export function formatDriveJobListLine(job: BackgroundJobEntry): string {
  const prompt = job.promptSummary || job.description || "(no prompt summary)";
  const launchCwd = job.launchCwd ?? job.cwd ?? "(unknown cwd)";
  const cli = job.cli ?? "unknown";
  return [
    `${job.jobId}`,
    `status=${job.status}`,
    `cli=${cli}`,
    `ownerSession=${job.sessionId}`,
    `externalSessionId=${job.ccSessionId ?? "pending"}`,
    `launchCwd=${launchCwd}`,
    ...(job.worktreePath ? [`worktree=${job.worktreePath}`] : []),
    ...(job.worktreeBranch ? [`branch=${job.worktreeBranch}`] : []),
    ...(job.worktreeLifecycle ? [`lifecycle=${job.worktreeLifecycle}`] : []),
    `startedAt=${new Date(job.startedAt).toISOString()}`,
    `duration=${jobDurationSeconds(job)}`,
    `changedFiles=${changedFilesSummary(job)}`,
    `prompt="${prompt}"`,
  ].join("  ");
}

const DEFAULT_DRIVE_JOB_RESULT_CHARS = 800;
const DRIVE_JOB_RESULT_TRUNCATED_SUFFIX = "…(truncated, use inspect for full)";

function isTerminalDriveJob(job: BackgroundJobEntry): boolean {
  return job.status === "completed" || job.status === "failed" || job.status === "cancelled";
}

function driveJobResultChars(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_DRIVE_JOB_RESULT_CHARS;
  return Math.floor(value);
}

function truncateDriveJobResult(finalText: string, maxChars: number): string {
  const characters = Array.from(finalText);
  if (characters.length <= maxChars) return finalText;
  return `${characters.slice(0, maxChars).join("")}${DRIVE_JOB_RESULT_TRUNCATED_SUFFIX}`;
}

function formatDriveJobListBlock(job: BackgroundJobEntry, resultChars: number): string {
  const lines = [formatDriveJobListLine(job)];
  if (isTerminalDriveJob(job) && resultChars > 0 && job.finalText) {
    const resultLines = truncateDriveJobResult(job.finalText, resultChars)
      .split("\n")
      .map((line) => `  ${line}`);
    lines.push("finalText:", ...resultLines);
  }
  return lines.join("\n");
}

export const driveAgentJobsToolDef: ToolDefinition = {
  name: "DriveAgentJobs",
  description:
    "List, inspect, cancel, or clean up background DriveAgent jobs. action:'list' without cwd defaults to " +
    "the current CodeShell session, not by cwd; all:true expands that to every session. status " +
    "defaults to running, so use " +
    "status:'all' to include completed, failed, and cancelled retained jobs. Before launching " +
    "writable DriveAgent work, pass cwd as a cross-session conflict filter; cwd is not a grouping " +
    "or ownership dimension. Results include prompt summary, owner session, launchCwd, CLI kind, " +
    "status, start time, and known changed files. With status:'all', list groups active jobs before " +
    "terminal jobs and includes each terminal job's " +
    "available/non-empty finalText result summary, so you usually do not need to inspect every " +
    "completed job. Use " +
    "resultChars to control each result summary (default 800; 0 or less hides results). " +
    "Use action:'inspect' with jobId for full details, action:'cancel' to abort a running process, " +
    "or action:'cleanup' with cleanup:'detach'/'discard' for a retained isolated worktree.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "inspect", "cancel", "cleanup"],
        description: "What to do. Defaults to list.",
      },
      jobId: {
        type: "string",
        description: "DriveAgent jobId for inspect or cancel.",
      },
      cwd: {
        type: "string",
        description:
          "When listing, use the effective workspace containing this cwd as a cross-session filter for conflict inspection. A job's launch cwd is output metadata, not a grouping or ownership key; omit cwd to list the current CodeShell session.",
      },
      status: {
        type: "string",
        enum: ["running", "all"],
        description: "When listing: running (default) or all retained DriveAgent jobs.",
      },
      all: {
        type: "boolean",
        description:
          "When listing without cwd: true lists DriveAgent jobs from every session; default lists only this session when session context exists.",
      },
      resultChars: {
        type: "number",
        default: DEFAULT_DRIVE_JOB_RESULT_CHARS,
        description:
          "When listing, maximum characters of finalText shown for each terminal job. Defaults to 800; 0 or a negative number hides results and returns summary-only job entries. Use inspect for the full result.",
      },
      cleanup: {
        type: "string",
        enum: ["keep", "detach", "discard"],
        description:
          "With action cleanup: keep unlocks/preserves; detach removes the directory only when it holds no uncommitted changes or ignored files of its own; discard removes directory and managed branch.",
      },
    },
  },
};

function jobIdArg(args: Record<string, unknown>): string | undefined {
  const camel = typeof args.jobId === "string" ? args.jobId.trim() : "";
  if (camel) return camel;
  const snake = typeof args.job_id === "string" ? args.job_id.trim() : "";
  return snake || undefined;
}

function listDriveAgentJobs(args: Record<string, unknown>, ctx?: ToolContext): string {
  const rawCwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : undefined;
  const cwd = rawCwd ? normalizeCwdPath(rawCwd) : undefined;
  const sessionId = ctx?.sessionId;
  const listAllSessions = args.all === true || !!cwd || !sessionId;
  const status = args.status === "all" ? "all" : "running";
  let jobs = cwd
    ? backgroundJobRegistry.listByWorkspaceCwd(cwd)
    : listAllSessions || !sessionId
      ? backgroundJobRegistry.list()
      : backgroundJobRegistry.listForSession(sessionId);
  jobs = jobs.filter(isDriveAgentJob);
  if (status === "running") {
    jobs = jobs.filter((job) => job.status === "running" || job.status === "cancelling");
  }

  if (jobs.length === 0) {
    if (cwd) return `No ${status} DriveAgent jobs in the effective workspace containing ${cwd}.`;
    if (listAllSessions) return `No ${status} DriveAgent jobs in this process.`;
    return `No ${status} DriveAgent jobs in this session.`;
  }
  const resultChars = driveJobResultChars(args.resultChars);
  if (resultChars <= 0) return jobs.map(formatDriveJobListLine).join("\n");
  const activeJobs = jobs.filter((job) => !isTerminalDriveJob(job));
  const terminalJobs = jobs.filter(isTerminalDriveJob);
  const activeOutput = activeJobs.map(formatDriveJobListLine).join("\n");
  const terminalOutput = terminalJobs
    .map((job) => formatDriveJobListBlock(job, resultChars))
    .join("\n\n");
  if (activeOutput && terminalOutput) {
    return [
      `Active DriveAgent jobs:\n${activeOutput}`,
      `Terminal DriveAgent jobs:\n${terminalOutput}`,
    ].join("\n\n");
  }
  return activeOutput || terminalOutput;
}

function inspectDriveAgentJob(jobId: string | undefined): string {
  if (!jobId) return "Error: jobId is required.";
  const job = backgroundJobRegistry.get(jobId);
  if (!job || !isDriveAgentJob(job)) return `Error: DriveAgent jobId "${jobId}" not found.`;
  const lines = [
    `jobId: ${job.jobId}`,
    `status: ${job.status}`,
    `cli: ${job.cli ?? "unknown"}`,
    `ownerSession: ${job.sessionId}`,
    `externalSessionId: ${job.ccSessionId ?? "pending"}`,
    `launchCwd: ${job.launchCwd ?? job.cwd ?? "(unknown cwd)"}`,
    `startedAt: ${new Date(job.startedAt).toISOString()}`,
    `duration: ${jobDurationSeconds(job)}`,
    `prompt: ${job.promptSummary || job.description || "(no prompt summary)"}`,
    `description: ${job.description}`,
  ];
  if (job.isolation) lines.push(`isolation: ${job.isolation}`);
  if (job.worktreePath) lines.push(`worktreePath: ${job.worktreePath}`);
  if (job.worktreeBranch) lines.push(`worktreeBranch: ${job.worktreeBranch}`);
  if (job.worktreeBaseRef) lines.push(`worktreeBaseRef: ${job.worktreeBaseRef}`);
  if (job.worktreeCleanup) lines.push(`worktreeCleanup: ${job.worktreeCleanup}`);
  if (job.worktreeLifecycle) lines.push(`worktreeLifecycle: ${job.worktreeLifecycle}`);
  if (job.finishedAt !== undefined)
    lines.push(`finishedAt: ${new Date(job.finishedAt).toISOString()}`);
  if (job.progress) {
    lines.push(
      `lastActivityAt: ${new Date(job.progress.lastActivityAt).toISOString()}`,
      `activityEvents: ${job.progress.eventCount}`,
    );
    if (job.progress.phase) lines.push(`phase: ${job.progress.phase}`);
    if (job.progress.summary) lines.push(`activity: ${job.progress.summary}`);
    const { permissionDenials, awaitingApprovalSince, blocked } = job.progress;
    if (permissionDenials) lines.push(`permissionDenials: ${permissionDenials}`);
    if (blocked) lines.push(`blocked: ${blocked} (stopped early)`);
    if (awaitingApprovalSince && job.status === "running")
      lines.push(`awaitingApprovalSince: ${new Date(awaitingApprovalSince).toISOString()}`);
    if (job.progress.recentEvents?.length)
      lines.push(
        "recentActivity:",
        ...job.progress.recentEvents.map(
          (event) => `- ${new Date(event.at).toISOString()}: ${event.summary}`,
        ),
      );
  }
  if (job.changedFiles && job.changedFiles.length > 0) {
    lines.push("changedFiles:", ...job.changedFiles.map((file) => `- ${file}`));
  } else {
    lines.push("changedFiles: unknown");
  }
  if (job.finalText) lines.push("finalText:", job.finalText);
  return lines.join("\n");
}

async function cancelDriveAgentJob(jobId: string | undefined): Promise<string> {
  if (!jobId) return "Error: jobId is required.";
  const job = backgroundJobRegistry.get(jobId);
  if (!job || !isDriveAgentJob(job)) return `Error: DriveAgent jobId "${jobId}" not found.`;
  if (job.status !== "running") {
    return `DriveAgent job ${jobId} is already ${job.status}; nothing to cancel.`;
  }
  if (!job.abort) {
    return `Error: DriveAgent job ${jobId} has no cancellation handle recorded.`;
  }

  const finalText = `DriveAgent job ${jobId} cancelled by DriveAgentJobs.`;
  const ok = await backgroundJobRegistry.cancel(jobId, { finalText });
  if (!ok) return `Failed to cancel DriveAgent job ${jobId}.`;
  if (job.observeOnly) return `DriveAgent job ${jobId} cancellation requested.`;
  notificationQueue.enqueue(
    {
      agentId: jobId,
      description: job.description,
      status: "cancelled",
      workKind: "cc",
      error: finalText,
      ccSessionId: job.ccSessionId,
      ...(job.changedFiles?.length
        ? { changedFiles: job.changedFiles, cwd: job.launchCwd ?? job.cwd }
        : {}),
      ...(job.originClientMessageId ? { originClientMessageId: job.originClientMessageId } : {}),
      worktree: driveWorktree(job, job.worktreeLifecycle),
      enqueuedAt: Date.now(),
    },
    job.sessionId,
  );
  return `DriveAgent job ${jobId} cancelled.`;
}

function cleanupDriveAgentWorktree(jobId: string | undefined, requested: unknown): string {
  if (!jobId) return "Error: jobId is required.";
  const job = backgroundJobRegistry.get(jobId);
  if (!job || !isDriveAgentJob(job)) return `Error: DriveAgent jobId "${jobId}" not found.`;
  if (job.status === "running" || job.status === "cancelling") {
    return `Error: DriveAgent job ${jobId} is still ${job.status}; cancel or wait before cleanup.`;
  }
  if (!job.worktreePath || !job.worktreeBranch) {
    return `Error: DriveAgent job ${jobId} has no managed worktree.`;
  }
  const action =
    requested === "keep" || requested === "detach" || requested === "discard"
      ? requested
      : undefined;
  if (!action) return "Error: cleanup must be keep, detach, or discard.";
  if (!existsSync(job.worktreePath)) {
    return `Worktree directory is already absent: ${job.worktreePath} (lifecycle ${job.worktreeLifecycle ?? "unknown"}).`;
  }
  const foreground = [...foregroundDriveLeases.values()].filter(
    (lease) =>
      isPathInside(normalizeCwdPath(job.worktreePath!), normalizeCwdPath(lease.cwd)) ||
      lease.effectiveWorkspaceRoot === normalizeCwdPath(job.worktreePath!),
  );
  if (foreground.length) {
    return `Error: worktree ${job.worktreePath} is in use by foreground DriveAgent run(s): ${foreground.map((lease) => lease.leaseId).join(", ")}.`;
  }
  const active = backgroundJobRegistry
    .listRunningByCwd(job.worktreePath)
    .filter((entry) => entry.jobId !== jobId && isDriveAgentJob(entry));
  if (active.length > 0) {
    return `Error: worktree ${job.worktreePath} is in use by running DriveAgent job(s): ${active.map((entry) => entry.jobId).join(", ")}.`;
  }
  try {
    if (action === "keep") {
      unlockWorktree(job.worktreePath);
      const note = `Worktree kept at ${job.worktreePath}; branch ${job.worktreeBranch} preserved.`;
      backgroundJobRegistry.recordWorktreeLifecycle(jobId, "kept", note);
      return note;
    }
    if (action === "detach") {
      const state = inspectWorktreeChanges(
        job.worktreePath,
        job.worktreeBaseRef,
        job.worktreeBranch,
      );
      const unsaved = state.uncommitted
        ? "uncommitted changes"
        : state.detachedHead
          ? "a HEAD on no branch"
          : state.ignoredFiles.length > 0
            ? describeIgnoredFiles(state.ignoredFiles)
            : undefined;
      if (unsaved) {
        return (
          `Error: detach refused because ${job.worktreePath} has ${unsaved}. ` +
          `Use keep or explicit discard.`
        );
      }
    }
    unlockWorktree(job.worktreePath);
    const removal = removeWorktree(job.worktreePath, action === "discard", {
      prefix: job.worktreeBranchPrefix,
      branch: job.worktreeBranch,
      force: action === "discard",
    });
    if (action === "discard" && removal.branchDeleted === false) {
      const note =
        `Worktree directory removed; branch ${removal.branch ?? job.worktreeBranch} preserved because ` +
        `deletion failed: ${removal.branchError ?? "unknown error"}.`;
      backgroundJobRegistry.recordWorktreeLifecycle(jobId, "cleanup-failed", note);
      return `Warning: ${note}`;
    }
    const lifecycle = action === "discard" ? "discarded" : "detached";
    const note =
      action === "discard"
        ? `Worktree ${job.worktreePath} and branch ${job.worktreeBranch} deleted.`
        : `Worktree directory ${job.worktreePath} removed; branch ${job.worktreeBranch} preserved.`;
    backgroundJobRegistry.recordWorktreeLifecycle(jobId, lifecycle, note);
    return note;
  } catch (error) {
    const note = `Cleanup failed for ${job.worktreePath}: ${error instanceof Error ? error.message : String(error)}.`;
    backgroundJobRegistry.recordWorktreeLifecycle(jobId, "cleanup-failed", note);
    return `Error: ${note}`;
  }
}

export async function driveAgentJobsTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  const action =
    args.action === "inspect" ||
    args.action === "cancel" ||
    args.action === "cleanup" ||
    args.action === "list"
      ? args.action
      : "list";
  if (action === "inspect") return inspectDriveAgentJob(jobIdArg(args));
  if (action === "cancel") return await cancelDriveAgentJob(jobIdArg(args));
  if (action === "cleanup") return cleanupDriveAgentWorktree(jobIdArg(args), args.cleanup);
  return listDriveAgentJobs(args, ctx);
}
