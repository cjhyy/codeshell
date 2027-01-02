import { reportBackgroundWorkChange } from "../../runtime/background-work-lifecycle.js";
import { backgroundWaitRef } from "../../runtime/background-wait.js";
/**
 * Registry of NON-agent background jobs (GenerateVideo poll loops, DriveAgent
 * external CLI runs). Mirrors the role `asyncAgentRegistry` plays for background
 * sub-agents, but a job is not an agent — it has no transcript and must NOT
 * show up in AgentStatus.
 *
 * The engine's wait-for-background loop parks the turn until a session has no
 * more RUNNING jobs, so the goal-stop-hook doesn't force the model to busy-loop
 * with `sleep` while a video renders (the s-mqe0ox7n-a8d11c26 bug).
 *
 * Finished jobs are RETAINED (status flips to completed/failed, result stored)
 * so the background panel can show them + let the user open the result — they
 * don't vanish the instant they complete (#2/#5). Retention is bounded:
 *   - event-driven: a session's jobs are dropped when the session is deleted
 *     (dropForSession, wired to session close/delete);
 *   - a generous per-session cap on TERMINAL jobs is a pure memory backstop for
 *     a session that spawns hundreds of jobs and is never deleted.
 *
 * Process-local singleton, same pattern as asyncAgentRegistry. The video/Drive
 * loops run in the main engine process, so start/finish and the engine's wait
 * loop observe the same instance.
 */

import { normalizeCwdPath } from "../../utils/cwd-normalize.js";
import { execFileSync } from "node:child_process";
import { repositoryGitSync } from "../../workspace/repository-git.js";
import { backgroundJobHistory, permissionProgressFields } from "./background-job-history.js";
import type { SubAgentWorktree, SubAgentDelivery } from "../../types.js";
import type { BackgroundWorktree } from "../../session/item-fold/events.js";
import type { BrowserWork } from "../../session/item-fold/browser.js";
import { notificationQueue } from "./agent-notifications.js";

export type BackgroundWorktreeDelivery = SubAgentWorktree & Omit<SubAgentDelivery, "id">;

/** Where an isolated job ran and, once settled, whether its worktree was kept. */
export function jobWorktree(entry: BackgroundJobEntry): BackgroundWorktree | undefined {
  if (!entry.worktreePath && !entry.worktreeBranch) return undefined;
  const lifecycle = entry.worktreeLifecycle;
  return {
    ...(entry.worktreePath ? { path: entry.worktreePath } : {}),
    ...(entry.worktreeBranch ? { branch: entry.worktreeBranch } : {}),
    ...(lifecycle === "kept" || lifecycle === "detached" || lifecycle === "discarded"
      ? { disposition: lifecycle }
      : {}),
  };
}
function isValidSessionId(sid: unknown): sid is string {
  return typeof sid === "string" && sid.length > 0;
}

type Listener = () => void;

export type BackgroundJobStatus = "running" | "cancelling" | "completed" | "failed" | "cancelled";
export type BackgroundJobKind = "drive-agent" | "video" | "job";
export type ExternalCliKind = "claude" | "codex";

/** Observed activity, never a synthetic heartbeat or a completion estimate. */
export interface BackgroundJobProgress {
  lastActivityAt: number;
  eventCount: number;
  phase?: "starting" | "thinking" | "tool" | "responding";
  summary?: string;
  recentEvents?: Array<{ at: number; summary: string }>;
  /** Operations the external agent was refused by its permission mode or by the
   *  user. A job that ends with a non-zero count did not fully complete. */
  permissionDenials?: number;
  /** Operations the external agent's own sandbox or policy refused without an
   *  approval request, so no one was asked. Counted apart from
   *  `permissionDenials`; a non-zero count also means "did not fully complete". */
  sandboxBlocked?: number;
  /** Commands the external agent ran that ended failed (failed status or a
   *  non-zero exit code). A plain count: a command fails for many reasons, so
   *  it says nothing about a refusal and nothing about the job's own result. */
  failedCommands?: number;
  /** Host receive time since which the job has waited on a user approval. */
  awaitingApprovalSince?: number;
  /** Set when the host stopped the job because it could not make progress. */
  blocked?: "permission";
}

/** Generous per-session cap on retained terminal jobs — a leak backstop, not a
 *  UX limit; a human never spawns this many background jobs in one session. */
const MAX_TERMINAL_JOBS_PER_SESSION = 50;

/** A background job, running or finished. */
export interface BackgroundJobEntry {
  jobId: string;
  sessionId: string;
  /** Machine-readable kind for tools that need to target a subset of jobs. */
  kind?: BackgroundJobKind;
  observeOnly?: boolean;
  /** The Host owns the work; a later worker re-follows it instead of marking it interrupted. */
  hostHeld?: boolean;
  /** The browser wait or transfer this job follows. Its tool row stays open until told how it ended. */
  browserWork?: BrowserWork;
  /** Human description (e.g. "Generating video: <prompt>"). Shown to the goal
   *  judge (running) and in the background panel (all). */
  description: string;
  status: BackgroundJobStatus;
  startedAt: number;
  progress?: BackgroundJobProgress;
  /** Set when status flips to a terminal state. */
  finishedAt?: number;
  /** Result summary (video URL, DriveAgent final text) or error message. */
  finalText?: string;
  /** External CLI session id, when the job is a DriveAgent run — lets the host
   *  read that CLI's transcript to attribute file changes (#6). */
  ccSessionId?: string;
  /** OS pid of the external CLI, so history can tell whether it outlived its owner. */
  processId?: number;
  /** Files the external agent changed (parsed from its transcript, #6). */
  changedFiles?: string[];
  /** Directory in which the external job was launched. This is an audit/listing
   *  snapshot, not necessarily the workspace the job ultimately writes. */
  launchCwd?: string;
  /** @deprecated Back-compatible serialized alias of launchCwd. */
  cwd?: string;
  /** Normalized snapshot of the declared effective workspace cwd. Preserved
   *  separately from its resolved root for mixed git-resolution fallback. */
  effectiveWorkspaceCwd?: string;
  /** Canonical source workspace before per-run isolation. Unlike
   * effectiveWorkspaceRoot, this remains the main checkout for linked
   * worktrees so later writers targeting that checkout can auto-isolate too. */
  workspaceRoot?: string;
  /** Canonical conflict identity: git worktree root when resolvable, otherwise
   *  the normalized effective workspace cwd. */
  effectiveWorkspaceRoot?: string;
  /** Git common dir identifies the main repository shared by linked worktrees.
   *  Conflict checks deliberately compare worktree roots, so separate
   *  worktrees of the same repository remain isolated. */
  gitCommonDir?: string;
  /** Whether effectiveWorkspaceRoot came from git or the cwd fallback. */
  effectiveWorkspaceKind?: "git-worktree" | "cwd";
  /** DriveAgent prompt summary, separate from the UI-oriented description. */
  promptSummary?: string;
  /** External CLI kind for DriveAgent jobs. */
  cli?: ExternalCliKind;
  /** DriveAgent workspace lifecycle metadata. */
  isolation?: "current" | "worktree" | "none";
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeBaseRef?: string;
  worktreeDelivery?: BackgroundWorktreeDelivery;
  worktreeCleanup?: "auto" | "keep" | "detach" | "discard";
  worktreeBranchPrefix?: string;
  worktreeLifecycle?: "running" | "kept" | "detached" | "discarded" | "cleanup-failed";
  /** Client message that launched this external job. */
  originClientMessageId?: string;
  /** Optional cancellation hook for jobs backed by a live process. It may
   *  return a richer terminal outcome when cancellation races with a result
   *  that must still be retained (for example, a remotely rendered video). */
  abort?: () => void | BackgroundJobOutcome | Promise<void | BackgroundJobOutcome>;
}

/** Outcome passed to finish() to record how a job ended. */
export interface BackgroundJobOutcome {
  status?: "completed" | "failed" | "cancelled";
  finalText?: string;
  ccSessionId?: string;
  changedFiles?: string[];
  worktreeDelivery?: BackgroundWorktreeDelivery;
  worktreeLifecycle?: "running" | "kept" | "detached" | "discarded" | "cleanup-failed";
}

export interface BackgroundJobStartOptions {
  /** Retain a bounded, read-only snapshot for navigation after worker restart. */
  persist?: boolean;
  /** Persist, and let a later worker re-follow the Host-owned work (implies persist). */
  hostHeld?: boolean;
  browserWork?: BrowserWork;
  kind?: BackgroundJobKind;
  observeOnly?: boolean;
  /** Preferred name for the external process's launch directory. */
  launchCwd?: string;
  /** @deprecated Back-compatible alias for launchCwd. */
  cwd?: string;
  /** Optional host-declared workspace the job is expected to write. Defaults
   *  to launchCwd. This avoids guessing later shell `cd` commands. */
  effectiveWorkspaceCwd?: string;
  /** Source workspace before a job-specific worktree was created. */
  workspaceRoot?: string;
  promptSummary?: string;
  cli?: ExternalCliKind;
  isolation?: "current" | "worktree" | "none";
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeBaseRef?: string;
  worktreeCleanup?: "auto" | "keep" | "detach" | "discard";
  worktreeBranchPrefix?: string;
  originClientMessageId?: string;
  abort?: () => void | BackgroundJobOutcome | Promise<void | BackgroundJobOutcome>;
}

const CANCEL_WAIT_TIMEOUT_MS = 5_000;

interface EffectiveWorkspaceIdentity {
  root: string;
  kind: "git-worktree" | "cwd";
  gitCommonDir?: string;
}

/** Resolve once at registration/query time. Git failures and non-git paths
 *  intentionally collapse to the legacy normalized-cwd identity. */
function resolveEffectiveWorkspaceIdentity(cwd: string): EffectiveWorkspaceIdentity {
  const normalizedCwd = normalizeCwdPath(cwd);
  try {
    const git = repositoryGitSync(normalizedCwd, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
    ]);
    const output = execFileSync(git.file, git.args, {
      cwd: normalizedCwd,
      env: git.env,
      encoding: "utf-8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const [rawRoot, rawCommonDir] = output.split(/\r?\n/);
    if (rawRoot && rawCommonDir) {
      return {
        root: normalizeCwdPath(rawRoot),
        kind: "git-worktree",
        gitCommonDir: normalizeCwdPath(rawCommonDir),
      };
    }
  } catch {
    // Non-git, missing git, deleted cwd, and timeouts all retain legacy cwd
    // comparison semantics. Conflict detection must never break job launch.
  }
  return { root: normalizedCwd, kind: "cwd" };
}

function isActiveStatus(status: BackgroundJobStatus): boolean {
  return status === "running" || status === "cancelling";
}

async function waitForAbort(
  abort: () => void | BackgroundJobOutcome | Promise<void | BackgroundJobOutcome>,
): Promise<{ confirmed: boolean; outcome?: BackgroundJobOutcome }> {
  const timedOut = Symbol("abort timeout");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.resolve().then(abort),
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), CANCEL_WAIT_TIMEOUT_MS);
      }),
    ]);
    if (result === timedOut) return { confirmed: false };
    return {
      confirmed: true,
      ...(result && typeof result === "object" ? { outcome: result } : {}),
    };
  } catch {
    // Cancellation is best-effort; the terminal state still closes after the
    // abort hook settles or the hard deadline expires.
    return { confirmed: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class BackgroundJobRegistry {
  private jobs = new Map<string, BackgroundJobEntry>(); // jobId -> entry (insertion-ordered)
  private listeners = new Set<Listener>();
  private progressListeners = new Set<(entry: BackgroundJobEntry) => void>();
  observeProgress(listener: (entry: BackgroundJobEntry) => void) {
    this.progressListeners.add(listener);
    return () => this.progressListeners.delete(listener);
  }
  private persisted = new Set<string>();
  private lastPersistedAt = new Map<string, number>();

  /** Read the fixed delivery for an exact persisted job identity. */
  readDelivery(sessionId: string, jobId: string, startedAt: number) {
    return backgroundJobHistory.readDelivery(sessionId, jobId, startedAt);
  }

  /** Register a running job. Invalid sessionId is ignored (cannot be waited on). */
  start(
    jobId: string,
    sessionId: string,
    description = "",
    options?: BackgroundJobStartOptions,
  ): void {
    if (!isValidSessionId(sessionId)) return;
    if (options?.persist || options?.hostHeld) this.persisted.add(jobId);
    const rawLaunchCwd = options?.launchCwd ?? options?.cwd;
    const launchCwd = rawLaunchCwd ? normalizeCwdPath(rawLaunchCwd) : undefined;
    const effectiveWorkspaceCwd = options?.effectiveWorkspaceCwd
      ? normalizeCwdPath(options.effectiveWorkspaceCwd)
      : launchCwd;
    const workspaceIdentity = effectiveWorkspaceCwd
      ? resolveEffectiveWorkspaceIdentity(effectiveWorkspaceCwd)
      : undefined;
    this.jobs.set(jobId, {
      jobId,
      sessionId,
      ...(options?.kind ? { kind: options.kind } : {}),
      ...(options?.observeOnly && (options.kind === "drive-agent" || options.kind === "video")
        ? { observeOnly: true }
        : {}),
      ...(options?.hostHeld ? { hostHeld: true } : {}),
      description,
      status: "running",
      startedAt: Date.now(),
      ...(launchCwd ? { launchCwd, cwd: launchCwd } : {}),
      ...(effectiveWorkspaceCwd ? { effectiveWorkspaceCwd } : {}),
      ...(options?.workspaceRoot ? { workspaceRoot: normalizeCwdPath(options.workspaceRoot) } : {}),
      ...(workspaceIdentity
        ? {
            effectiveWorkspaceRoot: workspaceIdentity.root,
            effectiveWorkspaceKind: workspaceIdentity.kind,
            ...(workspaceIdentity.gitCommonDir
              ? { gitCommonDir: workspaceIdentity.gitCommonDir }
              : {}),
          }
        : {}),
      ...(options?.promptSummary ? { promptSummary: options.promptSummary } : {}),
      ...(options?.cli ? { cli: options.cli } : {}),
      ...(options?.isolation ? { isolation: options.isolation } : {}),
      ...(options?.worktreePath ? { worktreePath: normalizeCwdPath(options.worktreePath) } : {}),
      ...(options?.worktreeBranch ? { worktreeBranch: options.worktreeBranch } : {}),
      ...(options?.worktreeBaseRef ? { worktreeBaseRef: options.worktreeBaseRef } : {}),
      ...(options?.worktreeCleanup ? { worktreeCleanup: options.worktreeCleanup } : {}),
      ...(options?.worktreeBranchPrefix
        ? { worktreeBranchPrefix: options.worktreeBranchPrefix }
        : {}),
      ...(options?.worktreePath ? { worktreeLifecycle: "running" } : {}),
      ...(options?.originClientMessageId
        ? { originClientMessageId: options.originClientMessageId }
        : {}),
      ...(options?.browserWork ? { browserWork: options.browserWork } : {}),
      ...(options?.abort ? { abort: options.abort } : {}),
    });
    this.persist(jobId);
    this.notify();
    reportBackgroundWorkChange("job", jobId, this.jobs.get(jobId)!);
  }

  /** Mark a job terminal (retained, not deleted). Unknown id is a no-op (no
   *  notify) so a double-finish or a finish after reset stays quiet. `observed`
   *  records the end in the session without waking it. */
  finish(jobId: string, outcome?: BackgroundJobOutcome, observed = false): void {
    const entry = this.jobs.get(jobId);
    if (!entry) return;
    if (entry.status !== "running") return;
    entry.status = outcome?.status ?? "completed";
    entry.finishedAt = Date.now();
    if (outcome?.finalText !== undefined) entry.finalText = outcome.finalText;
    if (outcome?.ccSessionId !== undefined) entry.ccSessionId = outcome.ccSessionId;
    if (outcome?.changedFiles !== undefined) entry.changedFiles = outcome.changedFiles;
    if (outcome?.worktreeDelivery !== undefined) entry.worktreeDelivery = outcome.worktreeDelivery;
    if (outcome?.worktreeLifecycle !== undefined) {
      entry.worktreeLifecycle = outcome.worktreeLifecycle;
    }
    this.persist(jobId);
    if (entry.observeOnly || observed) this.publishResult(entry, true);
    this.evictTerminalOverCap(entry.sessionId);
    this.notify();
    reportBackgroundWorkChange("job", jobId, entry);
  }

  private publishResult(entry: BackgroundJobEntry, observeOnly = entry.observeOnly): void {
    const { jobId, sessionId, finishedAt, status } = entry;
    if (
      finishedAt === undefined ||
      status === "running" ||
      status === "cancelling"
    ) {
      return;
    }
    const finalText = entry.finalText?.slice(0, 24_000);
    notificationQueue.enqueue(
      {
        agentId: jobId,
        description: entry.description,
        ...(entry.browserWork ? { browserWork: entry.browserWork } : {}),
        workKind: entry.kind === "drive-agent" ? "cc" : "video",
        workRef: backgroundWaitRef("job", jobId, entry),
        ...(observeOnly ? { delivery: "observe-only" as const } : {}),
        status,
        ...(status === "failed" || (status === "cancelled" && !observeOnly)
          ? { error: finalText }
          : { finalText }),
        originClientMessageId: entry.originClientMessageId,
        ccSessionId: entry.ccSessionId,
        changedFiles: entry.changedFiles,
        ...(entry.changedFiles?.length ? { cwd: entry.launchCwd } : {}),
        permissionDenials: entry.progress?.permissionDenials,
        sandboxBlocked: entry.progress?.sandboxBlocked,
        worktree: jobWorktree(entry),
        enqueuedAt: finishedAt,
      },
      sessionId,
    );
  }

  get(jobId: string): BackgroundJobEntry | undefined {
    return this.jobs.get(jobId);
  }

  waitRef(jobId: string, sessionId?: string): string | undefined {
    const entry = this.jobs.get(jobId);
    if (sessionId && entry?.sessionId === sessionId) return backgroundWaitRef("job", jobId, entry);
  }

  /** Progress is polled by viewers; do not wake engine lifecycle waiters per token. */
  updateProgress(jobId: string, progress: BackgroundJobProgress): void {
    const entry = this.jobs.get(jobId);
    if (!entry || !isActiveStatus(entry.status)) return;
    if (!Number.isFinite(progress.lastActivityAt) || !Number.isSafeInteger(progress.eventCount))
      return;
    if (progress.eventCount < 0 || progress.lastActivityAt < (entry.progress?.lastActivityAt ?? 0))
      return;
    const clean = (text: string) => text.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 240);
    entry.progress = {
      lastActivityAt: Math.min(Date.now(), progress.lastActivityAt),
      eventCount: Math.max(entry.progress?.eventCount ?? 0, progress.eventCount),
      ...(progress.phase ? { phase: progress.phase } : {}),
      ...(progress.summary ? { summary: clean(progress.summary) } : {}),
      ...(progress.recentEvents
        ? {
            recentEvents: progress.recentEvents
              .slice(-8)
              .map((event) => ({ at: event.at, summary: clean(event.summary) })),
          }
        : {}),
      ...permissionProgressFields(progress),
    };
    for (const listener of this.progressListeners) {
      try {
        listener(entry);
      } catch {
        /* a disconnected observer cannot block the job */
      }
    }
    if (Date.now() - (this.lastPersistedAt.get(jobId) ?? 0) >= 2_000) this.persist(jobId);
  }

  private persist(jobId: string): void {
    const entry = this.jobs.get(jobId);
    if (!entry || !this.persisted.has(jobId)) return;
    backgroundJobHistory.write(entry);
    this.lastPersistedAt.set(jobId, Date.now());
  }

  /** Persist artifacts discovered while a running job is winding down. */
  recordArtifacts(
    jobId: string,
    artifacts: Pick<BackgroundJobOutcome, "ccSessionId" | "changedFiles"> & { processId?: number },
  ): void {
    const entry = this.jobs.get(jobId);
    if (!entry || !isActiveStatus(entry.status)) return;
    if (artifacts.ccSessionId !== undefined) entry.ccSessionId = artifacts.ccSessionId;
    if (Number.isSafeInteger(artifacts.processId) && artifacts.processId! > 0)
      entry.processId = artifacts.processId;
    if (artifacts.changedFiles !== undefined) entry.changedFiles = artifacts.changedFiles;
    this.persist(jobId);
  }

  /** Update retained DriveAgent lifecycle state after an explicit cleanup. */
  recordWorktreeLifecycle(
    jobId: string,
    lifecycle: NonNullable<BackgroundJobEntry["worktreeLifecycle"]>,
    note?: string,
  ): boolean {
    const entry = this.jobs.get(jobId);
    if (!entry || !entry.worktreePath) return false;
    entry.worktreeLifecycle = lifecycle;
    if (note)
      entry.finalText = `${entry.finalText ? `${entry.finalText}\n\n` : ""}[worktree lifecycle] ${note}`;
    this.persist(jobId);
    this.notify();
    reportBackgroundWorkChange("job", jobId, this.jobs.get(jobId)!);
    return true;
  }

  async cancel(
    jobId: string,
    outcome?: Omit<BackgroundJobOutcome, "status">,
    source: "panel" | "model" = "model",
  ): Promise<boolean> {
    const entry = this.jobs.get(jobId);
    if (!entry) return false;
    if (entry.status !== "running") return false;
    // Publish a non-terminal guard before invoking external code. A completion
    // callback may synchronously re-enter finish(); it must not publish
    // completed/failed, while cwd/session conflict checks must still see the
    // process as active until the abort hook confirms exit.
    entry.status = "cancelling";
    this.persist(jobId);
    this.notify();
    reportBackgroundWorkChange("job", jobId, entry);
    const { confirmed, outcome: abortOutcome } = entry.abort
      ? await waitForAbort(entry.abort)
      : { confirmed: false };

    // Session teardown/reset may have removed the entry while termination was
    // in flight. Do not resurrect or notify for a closed session.
    if (this.jobs.get(jobId) !== entry || entry.status !== "cancelling") return false;
    entry.status = abortOutcome?.status ?? "cancelled";
    entry.finishedAt = Date.now();
    const finalText = abortOutcome?.finalText ?? outcome?.finalText;
    const ccSessionId = abortOutcome?.ccSessionId ?? outcome?.ccSessionId;
    const changedFiles = abortOutcome?.changedFiles ?? outcome?.changedFiles;
    if (finalText !== undefined) entry.finalText = finalText;
    if (ccSessionId !== undefined) entry.ccSessionId = ccSessionId;
    if (changedFiles !== undefined) entry.changedFiles = changedFiles;
    this.persist(jobId);
    // Legacy cancellation can close on a timeout. A parked turn needs evidence
    // that the owner actually stopped before it can resume on cancellation.
    // A cancelled browser follower publishes nothing itself. Record the end without waking a run.
    if (entry.browserWork) this.publishResult(entry, true);
    else if (
      entry.observeOnly ? confirmed : entry.kind === "drive-agent" && entry.status === "cancelled"
    )
      this.publishResult(entry, entry.observeOnly || source === "panel");
    this.evictTerminalOverCap(entry.sessionId);
    this.notify();
    reportBackgroundWorkChange("job", jobId, entry);
    return true;
  }

  /** True while any running/cancelling job spawned by `sessionId` remains. */
  hasRunningForSession(sessionId: string): boolean {
    for (const e of this.jobs.values()) {
      if (e.sessionId === sessionId && isActiveStatus(e.status)) return true;
    }
    return false;
  }

  /** Running jobs spawned by `sessionId`. Feeds the goal judge's task list. */
  listRunningForSession(sessionId: string): BackgroundJobEntry[] {
    return [...this.jobs.values()].filter(
      (e) => e.sessionId === sessionId && isActiveStatus(e.status),
    );
  }

  /** Running jobs, across all sessions, in the same effective workspace.
   *
   * Git paths compare by canonical worktree root, so sibling launch directories
   * collide while distinct linked worktrees do not. A declared
   * effectiveWorkspaceCwd takes precedence over launchCwd. If either side could
   * not be resolved through git, exact launch-cwd matching remains the
   * conservative back-compatible fallback. */
  listRunningByCwd(cwd: string): BackgroundJobEntry[] {
    return this.listByWorkspaceCwd(cwd).filter((e) => isActiveStatus(e.status));
  }

  /** Running and retained terminal jobs in the effective workspace containing
   *  cwd. Used by DriveAgentJobs' cross-session cwd filter. */
  listByWorkspaceCwd(cwd: string): BackgroundJobEntry[] {
    const normalized = normalizeCwdPath(cwd);
    const queryIdentity = resolveEffectiveWorkspaceIdentity(normalized);
    return [...this.jobs.values()].filter((e) => {
      if (e.effectiveWorkspaceRoot === queryIdentity.root) return true;
      if (e.effectiveWorkspaceKind === "git-worktree" && queryIdentity.kind === "git-worktree") {
        return false;
      }
      // Mixed git-resolution states compare the declared effective cwd
      // snapshot. Only entries created before that field existed fall back to
      // the legacy launch cwd alias.
      return (e.effectiveWorkspaceCwd ?? e.launchCwd ?? e.cwd) === normalized;
    });
  }

  /** All jobs (running + retained terminal) for `sessionId`. Feeds the panel. */
  listForSession(sessionId: string): BackgroundJobEntry[] {
    return [...this.jobs.values()].filter((e) => e.sessionId === sessionId);
  }

  /** All jobs (running + retained terminal) across sessions. Feeds all-scope UI. */
  list(): BackgroundJobEntry[] {
    return [...this.jobs.values()];
  }

  /** Drop every job of a session — called when the session is deleted/closed. */
  dropForSession(sessionId: string): void {
    let removed = false;
    const aborts: Array<() => void | BackgroundJobOutcome | Promise<void | BackgroundJobOutcome>> =
      [];
    for (const [id, e] of this.jobs) {
      if (e.sessionId === sessionId) {
        // Delete first so a synchronous/queued completion caused by abort sees
        // no live registry entry and cannot publish a late result for a closed
        // session. Terminal jobs have nothing left to stop.
        this.jobs.delete(id);
        this.persisted.delete(id);
        this.lastPersistedAt.delete(id);
        if (isActiveStatus(e.status) && e.abort) aborts.push(e.abort);
        removed = true;
      }
    }
    for (const abort of aborts) {
      try {
        void Promise.resolve(abort()).catch(() => undefined);
      } catch {
        // teardown is best-effort across jobs; continue reaping the rest
      }
    }
    if (removed) this.notify();
    backgroundJobHistory.dropForSession(sessionId);
  }

  subscribe = (cb: Listener): (() => void) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };

  /** Test helper: drop all tracked jobs. */
  reset(): void {
    for (const jobId of this.persisted) {
      const entry = this.jobs.get(jobId);
      if (entry) backgroundJobHistory.dropForSession(entry.sessionId);
    }
    const aborts = [...this.jobs.values()].flatMap((entry) =>
      isActiveStatus(entry.status) && entry.abort ? [entry.abort] : [],
    );
    this.jobs.clear();
    this.persisted.clear();
    this.lastPersistedAt.clear();
    for (const abort of aborts) {
      try {
        void Promise.resolve(abort()).catch(() => undefined);
      } catch {
        // ignore
      }
    }
  }

  /** Backstop: keep at most MAX_TERMINAL_JOBS_PER_SESSION terminal jobs per
   *  session, evicting the oldest (insertion order). Running jobs never evicted. */
  private evictTerminalOverCap(sessionId: string): void {
    const terminal = [...this.jobs.values()].filter(
      (e) => e.sessionId === sessionId && !isActiveStatus(e.status),
    );
    const over = terminal.length - MAX_TERMINAL_JOBS_PER_SESSION;
    if (over <= 0) return;
    // Map iteration is insertion order → the first `over` terminal entries are
    // the oldest.
    for (let i = 0; i < over; i++) {
      this.jobs.delete(terminal[i].jobId);
      this.persisted.delete(terminal[i].jobId);
      this.lastPersistedAt.delete(terminal[i].jobId);
    }
  }

  private notify(): void {
    for (const cb of this.listeners) {
      try {
        cb();
      } catch {
        // isolate per-listener errors
      }
    }
  }
}

export const backgroundJobRegistry = new BackgroundJobRegistry();
