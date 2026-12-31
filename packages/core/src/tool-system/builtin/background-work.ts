/**
 * Unified view over the THREE kinds of async background work — background
 * sub-agents (asyncAgentRegistry), background jobs / video polls
 * (backgroundJobRegistry), and background shells (backgroundShellManager).
 *
 * Used by the goal-stop-hook to show the judge LLM what's still running, so it
 * can tell "the goal is done except for a finite task that will wake me" (a
 * download / video render → allow stop, wait for the wakeup) from "a long-lived
 * service that the goal doesn't depend on" (a dev server → judge the goal
 * normally). Replacing the old mechanical `hasRunningForSession` short-circuit:
 * a boolean can't distinguish a finite download from a never-ending dev server,
 * but the judge — given each task's kind + command — can.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { asyncAgentRegistry, type AsyncAgentStatus } from "./agent-registry.js";
import {
  backgroundJobRegistry,
  type BackgroundJobKind,
  type BackgroundJobProgress,
  type BackgroundJobStatus,
  type ExternalCliKind,
} from "./background-jobs.js";
import { backgroundJobHistory, type BackgroundJobUnknownReason } from "./background-job-history.js";
import {
  backgroundShellManager,
  type BackgroundWakePolicy,
  type BgShell,
} from "../../runtime/background-shell.js";
import { codeShellHome } from "../../utils/paths.js";

export type BackgroundWorkKind = "subagent" | "job" | "shell";

export interface BackgroundWorkItem {
  id: string;
  kind: BackgroundWorkKind;
  /** Human description for the judge (sub-agent task / video prompt / shell command). */
  description: string;
  wakePolicy: BackgroundWakePolicy;
  /**
   * For kind === "shell": a port the shell is listening on, if detected. A
   * listening port is a strong signal the shell is a long-lived service (dev
   * server) rather than a finite task — fed to the judge so it doesn't mistake
   * `make serve` / an opaquely-named server script for something to "wait on".
   */
  detectedPort?: number;
}

/** List every still-running background work item spawned by `sessionId`. */
export function listRunningBackgroundWork(sessionId: string): BackgroundWorkItem[] {
  const items: BackgroundWorkItem[] = [];

  for (const a of asyncAgentRegistry.listForSession(sessionId)) {
    if (a.status === "running") {
      items.push({
        kind: "subagent",
        id: a.agentId,
        description: a.description || a.name || a.agentType || "(background sub-agent)",
        wakePolicy: a.observeOnly ? "explicit" : "automatic",
      });
    }
  }

  for (const j of backgroundJobRegistry.listRunningForSession(sessionId)) {
    items.push({
      kind: "job",
      id: j.jobId,
      description: j.description || "(background job)",
      wakePolicy: j.observeOnly ? "explicit" : "automatic",
    });
  }

  for (const s of backgroundShellManager.listForSession(sessionId)) {
    if (s.status === "running" || s.status === "starting") {
      items.push({
        kind: "shell",
        id: s.shellId,
        description: s.command,
        wakePolicy: backgroundShellManager.wakePolicy(s.shellId, sessionId),
        ...(s.detectedPort != null ? { detectedPort: s.detectedPort } : {}),
      });
    }
  }

  return items;
}

/**
 * Running work eligible to drive another automatic continuation.
 */
export function hasWakeBearingWork(sessionId: string): boolean {
  return (
    asyncAgentRegistry
      .listForSession(sessionId)
      .some((agent) => agent.status === "running" && !agent.observeOnly) ||
    backgroundJobRegistry.listRunningForSession(sessionId).some((job) => !job.observeOnly) ||
    backgroundShellManager.hasExitWaitForSession(sessionId)
  );
}

// ─── UI-oriented listing ──────────────────────────────────────────────────
//
// `listRunningBackgroundWork` above is intentionally lossy — it exists to give
// the goal judge a flat "what's still running" description list. The desktop
// background panel needs richer, addressable rows (ids, status, timing) so it
// can group by kind, show finished items briefly, and drive per-item actions.
// This second listing serves that, leaving the judge contract untouched.

/** One background-work row for the desktop panel, discriminated by `kind`. */
export interface BackgroundWorkSourceSession {
  sessionId: string;
  shortId: string;
  title?: string;
  current: boolean;
}

type WithSource<T> = T & { sourceSession: BackgroundWorkSourceSession };

export type BackgroundWorkEntry =
  | WithSource<{
      kind: "shell";
      /** Full shell snapshot — the panel already renders this shape (output/kill
       *  still go through the dedicated agent/backgroundShells RPC by shellId). */
      shell: BgShell;
      canCancel?: boolean;
    }>
  | WithSource<{
      kind: "subagent";
      agentId: string;
      childSessionId?: string;
      runtimeGeneration?: number;
      canCancel?: boolean;
      name?: string;
      agentType?: string;
      description: string;
      status: AsyncAgentStatus;
      startedAt: number;
      finishedAt?: number;
    }>
  | WithSource<{
      kind: "job";
      jobId: string;
      canCancel?: boolean;
      description: string;
      status: BackgroundJobStatus | "unknown";
      /** Set with status "unknown": another live process owns the job, or its
       *  owner exited while the external CLI process is still alive. */
      unknownReason?: BackgroundJobUnknownReason;
      progress?: BackgroundJobProgress;
      startedAt: number;
      finishedAt?: number;
      /** Result summary / error, once finished. */
      finalText?: string;
      /** Files an external agent (DriveAgent) changed, parsed from its transcript. */
      changedFiles?: string[];
      /** Machine-readable job kind and external-session linkage for DriveAgent. */
      jobKind?: BackgroundJobKind;
      externalSessionId?: string;
      cli?: ExternalCliKind;
      cwd?: string;
      isolation?: "current" | "worktree" | "none";
      worktreePath?: string;
      worktreeBranch?: string;
      worktreeBaseRef?: string;
      hasWorktreeDelivery?: true;
      worktreeCleanup?: "auto" | "keep" | "detach" | "discard";
      worktreeLifecycle?: "running" | "kept" | "detached" | "discarded" | "cleanup-failed";
    }>;

type SessionTitleCacheEntry = { mtimeMs: number; title?: string };

const sessionTitleCache = new Map<string, SessionTitleCacheEntry>();

function shortSessionId(sessionId: string): string {
  return sessionId.length <= 10 ? sessionId : sessionId.slice(0, 10);
}

function readSessionTitle(sessionId: string): string | undefined {
  try {
    const statePath = join(codeShellHome(), "sessions", sessionId, "state.json");
    const st = statSync(statePath);
    const cached = sessionTitleCache.get(sessionId);
    if (cached && cached.mtimeMs === st.mtimeMs) return cached.title;
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as {
      title?: unknown;
      summary?: unknown;
    };
    const title =
      typeof raw.title === "string" && raw.title.trim()
        ? raw.title.trim()
        : typeof raw.summary === "string" && raw.summary.trim()
          ? raw.summary.trim()
          : undefined;
    sessionTitleCache.set(sessionId, { mtimeMs: st.mtimeMs, title });
    return title;
  } catch {
    return undefined;
  }
}

function sourceSession(
  currentSessionId: string,
  ownerSessionId: string,
): BackgroundWorkSourceSession {
  return {
    sessionId: ownerSessionId,
    shortId: shortSessionId(ownerSessionId),
    title: readSessionTitle(ownerSessionId),
    current: ownerSessionId === currentSessionId,
  };
}

/**
 * Every background-work item spawned by `sessionId`, with per-kind detail, for
 * the desktop panel. Includes finished sub-agents that are still within their
 * fade window (so a just-completed agent doesn't vanish before the user sees
 * it); shells carry their own terminal status and the panel decides how long to
 * keep them. Jobs are only ever present while running (the registry drops them
 * on finish).
 */
export function listBackgroundWorkForUI(
  sessionId: string,
  opts: { scope?: "session" | "all" } = {},
): BackgroundWorkEntry[] {
  const entries: BackgroundWorkEntry[] = [];
  const scope = opts.scope ?? "session";

  const shells =
    scope === "all"
      ? backgroundShellManager.list()
      : backgroundShellManager.listForSession(sessionId);
  for (const s of shells) {
    entries.push({
      kind: "shell",
      shell: s,
      canCancel: s.status === "starting" || s.status === "running",
      sourceSession: sourceSession(sessionId, s.sessionId),
    });
  }

  const now = Date.now();
  const agents =
    scope === "all" ? asyncAgentRegistry.list() : asyncAgentRegistry.listForSession(sessionId);
  for (const a of agents) {
    // Keep running agents, plus finished ones still inside their fade window so
    // a completion is briefly visible. (finishedFadeAt = finishedAt + 30s.)
    const fresh =
      a.status === "running" ||
      a.status === "cancelling" ||
      (a.finishedFadeAt != null && a.finishedFadeAt > now);
    if (!fresh) continue;
    const ownerSessionId = a.sessionId ?? sessionId;
    entries.push({
      kind: "subagent",
      agentId: a.agentId,
      childSessionId: a.childSessionId,
      runtimeGeneration: a.runtimeGeneration,
      canCancel: a.status === "running" && typeof a.abort === "function",
      name: a.name,
      agentType: a.agentType,
      description: a.description,
      status: a.status,
      startedAt: a.startedAt,
      finishedAt: a.finishedAt,
      sourceSession: sourceSession(sessionId, ownerSessionId),
    });
  }

  const jobs =
    scope === "all"
      ? backgroundJobRegistry.list()
      : backgroundJobRegistry.listForSession(sessionId);
  const liveIds = new Set(jobs.map((job) => job.jobId));
  const history = backgroundJobHistory
    .list(scope === "all" ? undefined : sessionId)
    .filter((job) => !liveIds.has(job.jobId));
  for (const j of [...jobs, ...history]) {
    const launchCwd = j.launchCwd ?? j.cwd;
    const live = liveIds.has(j.jobId);
    entries.push({
      kind: "job",
      jobId: j.jobId,
      canCancel: live && j.status === "running" && "abort" in j && typeof j.abort === "function",
      description: j.description,
      status: !live && (j.status === "running" || j.status === "cancelling") ? "unknown" : j.status,
      ...(!live && "unknownReason" in j && j.unknownReason
        ? { unknownReason: j.unknownReason }
        : {}),
      ...(j.progress ? { progress: structuredClone(j.progress) } : {}),
      startedAt: j.startedAt,
      ...(j.finishedAt != null ? { finishedAt: j.finishedAt } : {}),
      ...(j.finalText != null ? { finalText: j.finalText } : {}),
      ...(j.changedFiles && j.changedFiles.length ? { changedFiles: j.changedFiles } : {}),
      ...(j.kind ? { jobKind: j.kind } : {}),
      ...(j.ccSessionId ? { externalSessionId: j.ccSessionId } : {}),
      ...(j.cli === "claude" || j.cli === "codex" ? { cli: j.cli } : {}),
      ...(launchCwd ? { cwd: launchCwd } : {}),
      ...(j.isolation ? { isolation: j.isolation } : {}),
      ...(j.worktreePath ? { worktreePath: j.worktreePath } : {}),
      ...(j.worktreeBranch ? { worktreeBranch: j.worktreeBranch } : {}),
      ...(j.worktreeBaseRef ? { worktreeBaseRef: j.worktreeBaseRef } : {}),
      ...(j.worktreeDelivery ? { hasWorktreeDelivery: true as const } : {}),
      ...(j.worktreeCleanup ? { worktreeCleanup: j.worktreeCleanup } : {}),
      ...(j.worktreeLifecycle ? { worktreeLifecycle: j.worktreeLifecycle } : {}),
      sourceSession: sourceSession(sessionId, j.sessionId),
    });
  }

  return entries;
}

/**
 * Background job that may still be writing an external CLI session, from this
 * process's live registry or any other process's retained snapshot. Reads only
 * local state, so a busy worker cannot block a CC room on this check.
 */
export function findActiveBackgroundJobForExternalSession(
  cli: ExternalCliKind,
  externalSessionId: string,
): { jobId: string; sessionId: string; unknownReason?: BackgroundJobUnknownReason } | undefined {
  const live = backgroundJobRegistry
    .list()
    .find(
      (job) =>
        (job.status === "running" || job.status === "cancelling") &&
        job.cli === cli &&
        job.ccSessionId === externalSessionId,
    );
  if (live) return { jobId: live.jobId, sessionId: live.sessionId };
  const retained = backgroundJobHistory.findActiveForExternalSession(cli, externalSessionId);
  return retained
    ? {
        jobId: retained.jobId,
        sessionId: retained.sessionId,
        ...(retained.unknownReason ? { unknownReason: retained.unknownReason } : {}),
      }
    : undefined;
}

/** The user's explicit resolution of a task whose status no live process
 * reports. Refuses a job this process still controls. */
export function markBackgroundJobInterruptedForUI(input: {
  sessionId: string;
  jobId: string;
  expectedStartedAt: number;
}): boolean {
  const live = backgroundJobRegistry.get(input.jobId);
  if (live && live.sessionId === input.sessionId) return false;
  return backgroundJobHistory.markInterrupted(
    input.jobId,
    input.sessionId,
    input.expectedStartedAt,
  );
}

/** Deleting a Session must release its retained snapshots even when no worker
 * is running to receive agent/closeSession. */
export function dropBackgroundJobHistoryForSession(sessionId: string): void {
  backgroundJobHistory.dropForSession(sessionId);
}

/** Main-owned control path. The host must authorize the source Session before
 * forwarding this request; registry ownership and attempt are checked again
 * here so a delayed UI command cannot cancel a replacement process. */
export async function cancelBackgroundWorkForUI(input: {
  sessionId: string;
  kind: BackgroundWorkKind;
  workId: string;
  expectedStartedAt: number;
  expectedRuntimeGeneration?: number;
}): Promise<boolean> {
  if (input.kind === "shell") {
    const shell = backgroundShellManager.get(input.workId);
    if (
      !shell ||
      shell.sessionId !== input.sessionId ||
      shell.startedAt !== input.expectedStartedAt ||
      (shell.status !== "running" && shell.status !== "starting")
    )
      return false;
    return (await backgroundShellManager.kill(input.workId, input.sessionId)).ok;
  }
  if (input.kind === "subagent") {
    const agent = asyncAgentRegistry.get(input.workId);
    if (
      !agent ||
      agent.sessionId !== input.sessionId ||
      agent.startedAt !== input.expectedStartedAt ||
      agent.runtimeGeneration !== input.expectedRuntimeGeneration ||
      agent.status !== "running"
    )
      return false;
    return asyncAgentRegistry.cancel(input.workId);
  }
  const job = backgroundJobRegistry.get(input.workId);
  if (
    !job ||
    job.sessionId !== input.sessionId ||
    job.startedAt !== input.expectedStartedAt ||
    job.status !== "running" ||
    typeof job.abort !== "function"
  )
    return false;
  return backgroundJobRegistry.cancel(input.workId, undefined, "panel");
}

export {
  observeBackgroundWorkChange,
  reportBackgroundWorkChange,
  isBackgroundWorkChange,
  type BackgroundWorkChange,
} from "../../runtime/background-work-lifecycle.js";
