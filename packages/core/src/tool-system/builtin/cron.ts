/**
 * Cron tools — CronCreate, CronDelete, CronList.
 */

import { resolve } from "node:path";
import type { ToolDefinition } from "../../types.js";
import type { ToolContext } from "../context.js";
import { cronScheduler } from "../../automation/scheduler.js";
import type { CronJob, CronPermissionLevel, CreateJobOptions } from "../../automation/scheduler.js";
import { getCurrentSid } from "../../logging/logger.js";

export { cronListToolDef } from "./cron-list.definition.js";

/** Sink notified after a cron job is created/deleted, so the host (Electron
 *  main) can reload+arm the scheduler that actually executes jobs. The worker
 *  process only persists cron jobs (executionEnabled=false); without this the
 *  host never learns about an AI-created job until the user opens the UI. */
type CronChangedSink = () => void;
let cronChangedSink: CronChangedSink | null = null;
export function setCronChangedSink(sink: CronChangedSink | null): void {
  cronChangedSink = sink;
}
function fireCronChanged(): void {
  try {
    cronChangedSink?.();
  } catch {
    // Notifying the host is best-effort; never break the tool on it.
  }
}

export interface CronCreateAuthorityInput extends CreateJobOptions {
  name: string;
  schedule: string;
  prompt: string;
  /** Current Engine Session, used by Desktop Main as authority even for standalone jobs. */
  authoritySessionId?: string;
}

export type CronCreateAuthority = (input: CronCreateAuthorityInput) => Promise<CronJob>;

let cronCreateAuthority: CronCreateAuthority | null = null;

/** Desktop installs a Main-process delegate; other hosts keep the local scheduler path. */
export function setCronCreateAuthority(authority: CronCreateAuthority | null): void {
  cronCreateAuthority = authority;
}

export const cronCreateToolDef: ToolDefinition = {
  name: "CronCreate",
  description:
    "Create a scheduled automation job that runs a prompt on a recurring schedule. " +
    "Use this when the user asks to set up a recurring/automated/scheduled task " +
    "(monitoring, daily reports, periodic checks, etc.).\n\n" +
    "Translate the user's natural-language timing into the `schedule` field. Two forms:\n" +
    "  • Interval: '30s', '5m', '1h', '1d' (runs every N from creation).\n" +
    "  • Cron expression (5 fields: minute hour day-of-month month day-of-week) for " +
    "calendar times. Examples: '0 9 * * 1-5' = 9am every weekday; '0 */6 * * *' = every 6 hours; " +
    "'30 8 * * 1' = 8:30am every Monday. Day-of-week: 0=Sunday..6=Saturday.\n\n" +
    "For calendar schedules, set `timezone` to the user's IANA zone (e.g. 'Asia/Shanghai', " +
    "'America/New_York'); ask the user if unknown. Set `cwd` to the project the job operates on. " +
    "Leave `permissionLevel` as 'read-only' unless the user explicitly wants the job to modify code.\n\n" +
    "SELF-WAKEUP / background-task safety net: you can also schedule THIS job for yourself, with no user " +
    "request, to re-check on a long-running background task (a download, a build, a background shell/agent) " +
    "that might hang and never signal completion. Use a short interval + `once: true` + `continueInSession: true` " +
    "and a `prompt` that reminds you what to check, e.g. schedule '5m', once true, continueInSession true, " +
    "prompt 'check whether the yt-dlp download finished (BashOutput/ListShells); if still running, wait again'. " +
    "You wake back in THIS conversation with full context, inspect the task, and either finish or reschedule. " +
    "This is the right pattern for a simple poll-until-done loop or a hang safety net — prefer it over looping Sleep.",
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Short human-readable name for the job (e.g. '工作日晨间简报')",
      },
      schedule: {
        type: "string",
        description:
          "Interval ('5m','1h','1d') or a 5-field cron expression ('0 9 * * 1-5'). " +
          "Derive this from the user's described timing.",
      },
      prompt: { type: "string", description: "The task prompt the agent runs on each execution" },
      timezone: {
        type: "string",
        description:
          "IANA timezone for cron-expression schedules (e.g. 'Asia/Shanghai'). Optional; defaults to the host system's timezone.",
      },
      cwd: {
        type: "string",
        description: "Working directory / project the job runs in. Optional.",
      },
      permissionLevel: {
        type: "string",
        enum: ["read-only", "workspace-write", "full"],
        description:
          "What the job may do: 'read-only' (monitoring; default), 'workspace-write' (edit files), " +
          "'full' (edit + run git/gh to open PRs). Use the least privilege the task needs.",
      },
      browser: {
        type: "boolean",
        description:
          "true = each standalone run gets its own isolated browser (navigate/observe/act/inspect " +
          "tools). Set it only when the task must read or operate web pages. Default false = no browser.",
      },
      once: {
        type: "boolean",
        description:
          "true = one-shot: run once at the scheduled time, then auto-delete (for 'in N minutes / " +
          "at <time>, do X once' reminders, tasks, or a self-wakeup to re-check a background task). " +
          "Default false = recurring per `schedule`. " +
          "A one-shot still uses `schedule` for its time: interval '10m' = 10 minutes from now; " +
          "cron '0 7 25 6 *' = once at 07:00 on June 25.",
      },
      workspaceProfile: {
        type: "string",
        description:
          "Optional saved digital human (profile name) this job runs as. Only set it when the user " +
          "names one; omit to use the project's default behaviour.",
      },
      modelKey: {
        type: "string",
        description:
          "Optional explicit model key for every run (as shown in the model picker). Omit to use the " +
          "digital human's preference or the project default.",
      },
      continueInSession: {
        type: "boolean",
        description:
          "true = when the job fires, CONTINUE THE CURRENT conversation: the prompt is appended as " +
          "a new user turn to THIS chat session (restored from disk if needed), carrying its full " +
          "transcript / goal / context. Set this when the user says things like '一小时后接着做 / " +
          "继续 / in this conversation'. Default false = a fresh standalone session per run (right " +
          "for independent recurring tasks like daily reports). The current session id is resolved " +
          "automatically — you do NOT supply it.",
      },
    },
    required: ["name", "schedule", "prompt"],
  },
};

export async function cronCreateTool(
  args: Record<string, unknown>,
  context?: ToolContext,
): Promise<string> {
  if (
    args.continueInSession === true &&
    context?.toolVisibility?.behaviorProfile === "quickChatRestricted"
  )
    return "Error: 不能把定时任务绑定到快聊。请到主会话设置续接当前对话的定时任务。";
  const name = typeof args.name === "string" ? args.name : "";
  const schedule = typeof args.schedule === "string" ? args.schedule : "";
  const prompt = typeof args.prompt === "string" ? args.prompt : "";
  if (!name.trim() || !schedule.trim() || !prompt.trim()) {
    return "Error: name, schedule, and prompt are required";
  }
  if (name.length > 512 || schedule.length > 512 || prompt.length > 1024 * 1024) {
    return "Error: automation payload is too large";
  }
  const timezone =
    typeof args.timezone === "string"
      ? args.timezone
      : (() => {
          try {
            return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
          } catch {
            return undefined;
          }
        })();
  const requestedCwd = typeof args.cwd === "string" && args.cwd ? args.cwd : undefined;
  if (requestedCwd && requestedCwd.length > 32_768) return "Error: automation cwd is too long";
  if (context && requestedCwd && resolve(requestedCwd) !== resolve(context.cwd)) {
    return "Error: CronCreate cannot schedule work outside the current session workspace";
  }
  // The model may omit cwd, but production tool calls always have a host-owned
  // context. Bind to that authoritative workspace instead of creating a job
  // that later falls back to an unrelated process cwd.
  const cwd = context?.cwd ?? requestedCwd;
  const once = args.once === true;
  const browser = args.browser === true;
  const permissionLevel =
    args.permissionLevel === "read-only" ||
    args.permissionLevel === "workspace-write" ||
    args.permissionLevel === "full"
      ? (args.permissionLevel as CronPermissionLevel)
      : undefined;
  // Resolve "continue this conversation" to the current session id at create
  // time (the model never supplies it — getCurrentSid() reads the running
  // Engine's ALS context). Empty/unknown sid → treat as standalone.
  const resumeSessionId =
    args.continueInSession === true && getCurrentSid() ? getCurrentSid() : undefined;
  const stableWorkspace =
    context?.workspace && !context.workspace.projectId.startsWith("legacy-")
      ? {
          projectId: context.workspace.projectId,
          rootId: context.workspace.sessionMainRootId,
        }
      : undefined;
  let job: CronJob;
  try {
    const createInput: CronCreateAuthorityInput = {
      name,
      schedule,
      prompt,
      ...(timezone !== undefined ? { timezone } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(stableWorkspace ?? {}),
      ...(permissionLevel !== undefined ? { permissionLevel } : {}),
      ...(browser ? { browser: true } : {}),
      ...(once ? { once: true } : {}),
      ...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
      ...(args.workspaceProfile !== undefined
        ? { workspaceProfile: args.workspaceProfile as string }
        : {}),
      ...(args.modelKey !== undefined ? { modelKey: args.modelKey as string } : {}),
      ...(getCurrentSid() ? { authoritySessionId: getCurrentSid() } : {}),
    };
    if (cronCreateAuthority) {
      job = await cronCreateAuthority(createInput);
    } else {
      const {
        name: _name,
        schedule: _schedule,
        prompt: _prompt,
        authoritySessionId: _authoritySessionId,
        ...createOptions
      } = createInput;
      job = cronScheduler.create(name, schedule, prompt, createOptions);
    }
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
  fireCronChanged();
  const tz = job.timezone ? ` (${job.timezone})` : "";
  // Render the wall clock in the job's timezone so it matches the label.
  const next = job.nextRun
    ? new Date(job.nextRun).toLocaleString(
        undefined,
        job.timezone ? { timeZone: job.timezone } : undefined,
      )
    : "n/a";
  const cont = job.resumeSessionId ? "(到点续接当前对话,带上下文)" : "";
  if (job.once) {
    return `一次性任务 #${job.id} "${job.name}" 已创建${cont}。将于 ${next}${tz} 执行一次后自动删除。`;
  }
  return `Cron job #${job.id} "${job.name}" created${cont}. Schedule: ${job.schedule}${tz}. Next run: ${next}${tz}.`;
}

export const cronDeleteToolDef: ToolDefinition = {
  name: "CronDelete",
  description: "Delete a scheduled cron job by ID.",
  inputSchema: {
    type: "object",
    properties: {
      jobId: { type: "string", description: "The cron job ID to delete" },
    },
    required: ["jobId"],
  },
};

export async function cronDeleteTool(args: Record<string, unknown>): Promise<string> {
  const id = args.jobId as string;
  if (!id) return "Error: jobId is required";
  cronScheduler.loadJobs({ arm: false });
  const deleted = cronScheduler.delete(id);
  if (deleted) fireCronChanged();
  return deleted ? `Cron job #${id} deleted.` : `Cron job #${id} not found.`;
}

export async function cronListTool(_args: Record<string, unknown>): Promise<string> {
  cronScheduler.loadJobs({ arm: false });
  const jobs = cronScheduler.list();
  if (jobs.length === 0) return "No cron jobs scheduled.";
  const lines = jobs.map((j) => {
    const status = j.enabled ? "active" : "paused";
    const lastRun = j.lastRun ? new Date(j.lastRun).toLocaleString() : "never";
    const tz = j.timezone ? ` ${j.timezone}` : "";
    return `  #${j.id} "${j.name}" [${status}] ${j.schedule}${tz} | runs: ${j.runCount} | last: ${lastRun}`;
  });
  return `Cron Jobs (${jobs.length}):\n${lines.join("\n")}`;
}
