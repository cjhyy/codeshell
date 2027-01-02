/**
 * Goal mode P0 — run-scoped budget guardrails.
 *
 * `GoalConfig` is the normalized internal shape. Public entry points
 * (protocol/server, engine run) accept `string | GoalConfig` for
 * back-compat and call `normalizeGoal()` once at the boundary; everything
 * inward uses `GoalConfig`.
 *
 * The budget tracker is RUN-scoped (not per-turn like token-budget.ts):
 * it accumulates total tokens across turns and stamps a wall-clock start,
 * so an unattended goal run can't burn tokens or wall time without bound.
 */

import { createHash, randomUUID } from "node:crypto";
import { currentGoalDriver, decodeGoalDriver, goalDriverAlive, type GoalDriver } from "./driver.js";

export interface GoalConfig {
  /** Stable unique identity for this concrete armed goal instance. */
  goalId?: string;
  /** Monotonic control revision for edit/pause/resume race fencing. */
  revision?: number;
  /** The objective text shown to the judge / injected into context. */
  objective: string;
  /**
   * A paused goal remains persisted and visible, but is not inherited by a
   * bare send and does not install the run-level stop judge. Resuming flips
   * this back to false without creating a new goal identity.
   */
  paused?: boolean;
  /**
   * Why a paused goal is paused, when the writer said so. Lifecycle state like
   * `paused`: persisted beside the phase, never inside the lifecycle config.
   */
  pauseReason?: GoalPauseReason;
  /** Hard cap on total tokens (prompt+completion) for the whole goal run. */
  tokenBudget?: number;
  /** Hard cap on wall-clock duration of the whole goal run, in ms. */
  timeBudgetMs?: number;
  /**
   * Hard cap on total turns for this goal run. When set, it overrides the
   * engine's interactive maxTurns default — a goal ("keep going until done")
   * routinely needs more turns than a single interactive prompt, and the
   * stop-hook keeps re-blocking completion, so the 100-turn interactive
   * ceiling would silently truncate a long unattended goal. Drops
   * non-positive values to "no override". See GOAL_DEFAULT_MAX_TURNS for the
   * fallback applied when a goal is active but no explicit cap was given.
   */
  maxTurns?: number;
  /**
   * Max CONSECUTIVE times the on_stop judge may block termination before the
   * loop forces a stop (the "stuck on an unsatisfiable goal" backstop). A goal
   * that keeps legitimately making progress resets this every accepted turn, so
   * this only bites when the judge re-blocks over and over with no completion.
   * Overrides GOAL_DEFAULT_MAX_STOP_BLOCKS. Non-positive values are dropped.
   */
  maxStopBlocks?: number;
  /**
   * Epoch-ms timestamp of when the user last set/replaced this goal. The judge
   * uses it to anchor RELATIVE deadlines written in the objective ("做到3点"、
   * "until 15:00"): a bare "3点" is read as the first such time AFTER the goal
   * was set, not after "now" — otherwise, once the clock passes the deadline,
   * the judge could misread it as tomorrow's 3点 and never stop. Stamped at the
   * override site (Engine), preserved through normalize so a resumed/inherited
   * goal keeps its original anchor. Absent for goals created before this field
   * existed → the judge falls back to reasoning from current time alone.
   */
  setAtMs?: number;
}

/**
 * Why a goal is paused. A budget or limit that ran out (`time_budget`,
 * `token_budget`, `turn_limit`) and a stop for lack of progress
 * (`no_progress`) are pauses the user did not ask for; `user_stop` (the user
 * stopped the run) and `user` (the user paused the goal) are theirs. A resume
 * that could not start leaves `start_failed`. The user's next message resumes
 * the goal whatever the reason.
 */
export type GoalPauseReason =
  | "time_budget"
  | "token_budget"
  | "turn_limit"
  | "no_progress"
  | "user_stop"
  | "start_failed"
  | "user";

const GOAL_PAUSE_REASONS: readonly string[] = [
  "time_budget",
  "token_budget",
  "turn_limit",
  "no_progress",
  "user_stop",
  "start_failed",
  "user",
];

export function isGoalPauseReason(value: unknown): value is GoalPauseReason {
  return typeof value === "string" && GOAL_PAUSE_REASONS.includes(value);
}

/** A follow-up may inherit this live Goal version, but cannot re-arm or replace it. */
export interface GoalContinuation {
  goalId: string;
  revision: number;
  /** Present only for an explicit answer to a displayed question. */
  questionKey?: string;
}

export function assertGoalContinuation(
  expected: GoalContinuation | undefined,
  goal: GoalConfig | undefined,
  override?: unknown,
  disabled?: boolean,
): void {
  if (expected === undefined) return;
  if (
    !expected ||
    typeof expected.goalId !== "string" ||
    !expected.goalId ||
    !Number.isSafeInteger(expected.revision) ||
    expected.revision < 1 ||
    override !== undefined ||
    disabled ||
    !goal ||
    goal.paused ||
    goal.goalId !== expected.goalId ||
    goal.revision !== expected.revision
  )
    throw new Error(
      "Goal continuation is no longer authorized: the goal ended, paused, or changed",
    );
}

/** Persisted V1 lifecycle. Identity/control fields live outside config exactly once. */
export type GoalLifecycleConfig = Omit<
  GoalConfig,
  "goalId" | "revision" | "paused" | "pauseReason"
>;

export type GoalLifecycleTerminalReason =
  | "completed"
  | "cancelled"
  | "user_cleared"
  | "stop_blocks_exhausted"
  | "token_budget_exhausted"
  | "time_budget_exhausted"
  | "max_turns_exhausted";

/**
 * Goal-scoped accounting that survives runs, wakes, edits and pauses of the
 * same goal identity (Codex `time_used_seconds` / Claude Code `iterations`).
 * `rounds` counts judged attempts; `activeMs` is settled time spent running or
 * waiting on finite background work — paused and user-wait time excluded.
 * Display-only: no limit or budget reads it.
 */
export interface GoalProgress {
  rounds: number;
  activeMs: number;
}

/**
 * Why a waiting goal is parked. Only `background` time counts toward
 * `progress.activeMs`. A separate optional key instead of a new `waitingFor`
 * value: older decoders ignore unknown keys but reject unknown enum values.
 */
export type GoalWaitKind = "background" | "user";

/**
 * The question a `user` wait is parked on, as the host that parked it asked
 * it. Display data kept for a restart (the reply banner, the owner's notice);
 * core stores it and never reads it. `detail` is the question's structure
 * (`goal_progress.waitingForUserDetail`), validated by whoever reads it back.
 */
export interface GoalWaitQuestion {
  text: string;
  /** A host-accepted answer, fenced to the version of the question it answered. */
  answer?: { revision: number; text: string };
  detail?: Record<string, unknown>;
}

/** What a writer may record with a `user` wait; each key is optional. */
export interface GoalWaitDetail {
  /** The run that asked. */
  runId?: string;
  question?: GoalWaitQuestion;
}

const MAX_GOAL_RUN_ID_CHARS = 256;
const MAX_GOAL_QUESTION_CHARS = 64 * 1024;

function decodeGoalRunId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_GOAL_RUN_ID_CHARS
    ? value
    : undefined;
}

function decodeGoalWaitQuestion(value: unknown): GoalWaitQuestion | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { text, detail, answer } = value as Record<string, unknown>;
  if (typeof text !== "string" || !text.trim() || text.length > MAX_GOAL_QUESTION_CHARS)
    return undefined;
  return {
    text,
    ...(answer &&
    typeof answer === "object" &&
    "revision" in answer &&
    "text" in answer &&
    typeof answer.revision === "number" &&
    Number.isSafeInteger(answer.revision) &&
    typeof answer.text === "string" &&
    answer.text.trim() &&
    answer.text.length <= MAX_GOAL_QUESTION_CHARS
      ? { answer: { revision: answer.revision, text: answer.text } }
      : {}),
    ...(detail && typeof detail === "object" && !Array.isArray(detail)
      ? { detail: detail as Record<string, unknown> }
      : {}),
  };
}

/** `runId` / `question` of a wait, dropped to what is well-formed (never rejects the goal). */
function decodeGoalWaitDetail(value: { runId?: unknown; question?: unknown }): GoalWaitDetail {
  const runId = decodeGoalRunId(value.runId);
  const question = decodeGoalWaitQuestion(value.question);
  return { ...(runId ? { runId } : {}), ...(question ? { question } : {}) };
}

const MAX_CLOSED_QUESTIONS = 8;

function questionKey(text: string): string {
  return createHash("sha256").update(text.replace(/\s+/gu, " ").trim().toLowerCase()).digest("hex");
}

/** A bounded duplicate check scoped to the Goal, independent of consent and answer text. */
export function goalQuestionWasClosed(lifecycle: GoalLifecycleV1, text: string): boolean {
  const key = questionKey(text);
  if (lifecycle.closedQuestionKeys?.includes(key)) return true;
  // A pre-history record can still carry the last answered question.
  return (
    (lifecycle.phase === "active" || lifecycle.phase === "waiting") &&
    Boolean(lifecycle.question?.answer && questionKey(lifecycle.question.text) === key)
  );
}

export function rememberClosedGoalQuestion(
  lifecycle: GoalLifecycleV1,
  text: string,
): GoalLifecycleV1 {
  const key = questionKey(text);
  return {
    ...lifecycle,
    closedQuestionKeys: [
      ...(lifecycle.closedQuestionKeys ?? []).filter((old) => old !== key),
      key,
    ].slice(-MAX_CLOSED_QUESTIONS),
  };
}

interface GoalLifecycleBaseV1 {
  version: 1;
  goalId: string;
  revision: number;
  closedQuestionKeys?: string[];
  config: GoalLifecycleConfig;
  updatedAtMs: number;
  progress?: GoalProgress;
  /** Present while a run (`active`) or its background work (`waiting`) drives the goal. */
  driver?: GoalDriver;
}

export type GoalLifecycleV1 =
  | (GoalLifecycleBaseV1 & {
      phase: "active";
      /**
       * A question the host showed the user while the Goal keeps running (an
       * external runtime's non-blocking wait_for_user), and the run that asked.
       * Optional keys: older decoders ignore them; a park keeps them.
       */
      runId?: string;
      question?: GoalWaitQuestion;
    })
  | (GoalLifecycleBaseV1 & {
      phase: "paused";
      /**
       * Optional key, absent in records written before it existed and in
       * pauses whose writer gave no reason; older decoders ignore it.
       */
      pauseReason?: GoalPauseReason;
      /**
       * The run the pause ended, when its writer named one. Optional like
       * `pauseReason`; an edit of the paused goal drops it.
       */
      runId?: string;
    })
  | (GoalLifecycleBaseV1 & {
      phase: "waiting";
      waitingSinceMs: number;
      waitingFor: "finite_background_work";
      waitKind?: GoalWaitKind;
      /**
       * The open question and the run that asked (see `GoalWaitDetail`). A
       * `user` wait is parked on it; a `background` wait may carry one the
       * user has not answered yet.
       */
      runId?: string;
      question?: GoalWaitQuestion;
    })
  | (GoalLifecycleBaseV1 & {
      phase: "terminal";
      terminal: { reason: GoalLifecycleTerminalReason; atMs: number };
    });

export type GoalLifecyclePhase = GoalLifecycleV1["phase"];

/** A background result is not a user's answer or an explicit resume. */
export function goalBlocksAutomaticContinuation(lifecycle: GoalLifecycleV1 | undefined): boolean {
  return (
    lifecycle?.phase === "paused" ||
    (lifecycle?.phase === "waiting" && lifecycle.waitKind === "user")
  );
}

function isBackgroundWait(lifecycle: GoalLifecycleV1): boolean {
  return lifecycle.phase === "waiting" && lifecycle.waitKind === "background";
}

/** A background wait no live process holds: its work is gone and will never report. */
export function isGoalWaitAbandoned(lifecycle: GoalLifecycleV1 | undefined): boolean {
  return !!lifecycle && isBackgroundWait(lifecycle) && !goalDriverAlive(lifecycle.driver);
}

/** The interactive process driving the goal died. A run that ended, or was stopped, left no driver. */
export function isGoalCutOff(lifecycle: GoalLifecycleV1 | undefined): boolean {
  return (
    !!lifecycle &&
    (lifecycle.phase === "active" || isBackgroundWait(lifecycle)) &&
    lifecycle.driver?.continues === true &&
    !goalDriverAlive(lifecycle.driver)
  );
}

/** Record this process as the one whose interactive run drives an active goal. */
export function driveGoalLifecycle(lifecycle: GoalLifecycleV1): GoalLifecycleV1 {
  return lifecycle.phase === "active"
    ? { ...lifecycle, driver: currentGoalDriver(true) }
    : lifecycle;
}

/** Charge an open background wait up to now, before the process holding it exits. */
export function settleGoalWait(lifecycle: GoalLifecycleV1, nowMs = Date.now()): GoalLifecycleV1 {
  if (!isBackgroundWait(lifecycle)) return lifecycle;
  return {
    ...lifecycle,
    progress: settledGoalProgress(lifecycle, nowMs),
    waitingSinceMs: nowMs,
    updatedAtMs: nowMs,
  } as GoalLifecycleV1;
}

/** Nothing drives the goal any more: the run ended, the user stopped it, or its work was dropped. */
export function releaseGoalDriver(lifecycle: GoalLifecycleV1, nowMs = Date.now()): GoalLifecycleV1 {
  if (!lifecycle.driver) return lifecycle;
  const { driver: _driver, ...rest } = settleGoalWait(lifecycle, nowMs);
  return rest as GoalLifecycleV1;
}

function positiveSafeNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= Number.MAX_SAFE_INTEGER
  );
}

function positiveSafeInteger(value: unknown): number | undefined {
  if (!positiveSafeNumber(value)) return undefined;
  const integer = Math.floor(value);
  return integer >= 1 ? integer : undefined;
}

/** Add a user-controlled positive integer delta without producing Infinity or an unsafe integer. */
export function extendGoalLimit(current: number, addition: unknown): number {
  const delta = positiveSafeInteger(addition);
  if (delta === undefined) return current;
  const safeCurrent =
    typeof current === "number" && Number.isFinite(current) && current >= 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(current))
      : Number.MAX_SAFE_INTEGER;
  return Math.min(Number.MAX_SAFE_INTEGER, safeCurrent + delta);
}

function goalLifecycleConfig(goal: GoalConfig): GoalLifecycleConfig {
  const {
    goalId: _goalId,
    revision: _revision,
    paused: _paused,
    pauseReason: _pauseReason,
    ...config
  } = goal;
  return config;
}

/** Build one canonical lifecycle record from the compatibility GoalConfig view. */
export function createGoalLifecycle(
  goal: GoalConfig,
  phase: Exclude<GoalLifecyclePhase, "terminal" | "waiting"> = goal.paused === true
    ? "paused"
    : "active",
  nowMs = Date.now(),
): GoalLifecycleV1 {
  const base: GoalLifecycleBaseV1 = {
    version: 1,
    goalId: goal.goalId ?? randomUUID(),
    revision: positiveSafeInteger(goal.revision) ?? 1,
    config: goalLifecycleConfig(goal),
    updatedAtMs: nowMs,
  };
  if (phase === "paused" && isGoalPauseReason(goal.pauseReason))
    return { ...base, phase, pauseReason: goal.pauseReason };
  return { ...base, phase };
}

/** Compatibility view consumed by Engine/protocol while persistence uses the union. */
export function goalConfigFromLifecycle(lifecycle: GoalLifecycleV1): GoalConfig {
  return {
    ...lifecycle.config,
    goalId: lifecycle.goalId,
    revision: lifecycle.revision,
    ...(lifecycle.phase === "paused" ? { paused: true } : {}),
    ...(lifecycle.phase === "paused" && lifecycle.pauseReason
      ? { pauseReason: lifecycle.pauseReason }
      : {}),
  };
}

export function isGoalLifecycleArmable(lifecycle: GoalLifecycleV1): boolean {
  return lifecycle.phase === "active" || lifecycle.phase === "waiting";
}

export function isGoalLifecycleCurrent(lifecycle: GoalLifecycleV1): boolean {
  return lifecycle.phase !== "terminal";
}

/** Strict persisted decoder. Unknown versions and partial unions fail closed. */
export function decodeGoalLifecycle(value: unknown): GoalLifecycleV1 | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (candidate.version !== 1) return undefined;
  if (typeof candidate.goalId !== "string" || candidate.goalId.length === 0) return undefined;
  if (
    typeof candidate.revision !== "number" ||
    !Number.isSafeInteger(candidate.revision) ||
    candidate.revision < 1
  ) {
    return undefined;
  }
  if (
    typeof candidate.updatedAtMs !== "number" ||
    !Number.isFinite(candidate.updatedAtMs) ||
    candidate.updatedAtMs < 0
  ) {
    return undefined;
  }
  if (
    !candidate.config ||
    typeof candidate.config !== "object" ||
    Array.isArray(candidate.config)
  ) {
    return undefined;
  }
  const config = candidate.config as Record<string, unknown>;
  // Identity and mutable lifecycle state have one canonical owner. Reject
  // persisted payloads that duplicate them inside config instead of silently
  // accepting two potentially conflicting truths.
  for (const lifecycleKey of ["goalId", "revision", "paused", "pauseReason"]) {
    if (Object.prototype.hasOwnProperty.call(config, lifecycleKey)) return undefined;
  }
  if (typeof config.objective !== "string" || config.objective.trim().length === 0)
    return undefined;
  for (const key of ["tokenBudget", "timeBudgetMs", "maxTurns", "maxStopBlocks"]) {
    const field = config[key];
    if (field !== undefined && !positiveSafeNumber(field)) {
      return undefined;
    }
  }
  for (const key of ["maxTurns", "maxStopBlocks"]) {
    const field = config[key];
    if (field !== undefined && !Number.isSafeInteger(field)) return undefined;
  }
  if (
    config.setAtMs !== undefined &&
    (typeof config.setAtMs !== "number" ||
      !Number.isSafeInteger(config.setAtMs) ||
      config.setAtMs < 0)
  ) {
    return undefined;
  }
  const phase = candidate.phase;
  // Display-only accounting is decoded leniently: a malformed value drops the
  // counter, never the goal (a decode failure here makes the session unreadable).
  const progress = decodeGoalProgress(candidate.progress);
  const closedQuestionKeys = Array.isArray(candidate.closedQuestionKeys)
    ? candidate.closedQuestionKeys
        .slice(-MAX_CLOSED_QUESTIONS)
        .filter((key): key is string => typeof key === "string" && /^[a-f0-9]{64}$/.test(key))
    : [];
  const base = {
    version: 1 as const,
    goalId: candidate.goalId,
    revision: candidate.revision,
    config: { ...(config as GoalLifecycleConfig), objective: config.objective.trim() },
    ...(closedQuestionKeys.length ? { closedQuestionKeys } : {}),
    updatedAtMs: candidate.updatedAtMs,
    ...(progress ? { progress } : {}),
  };
  // Lenient like progress: an unreadable driver is no driver, so nothing runs or resumes on it.
  const driver = decodeGoalDriver(candidate.driver);
  const driven = driver ? { driver } : {};
  const hasWaitingFields =
    Object.prototype.hasOwnProperty.call(candidate, "waitingFor") ||
    Object.prototype.hasOwnProperty.call(candidate, "waitingSinceMs");
  const hasTerminalField = Object.prototype.hasOwnProperty.call(candidate, "terminal");
  if (phase === "active" || phase === "paused") {
    if (hasWaitingFields || hasTerminalField) return undefined;
    // Lenient like progress: an unknown reason drops the reason, never the goal.
    if (phase === "paused") {
      const runId = decodeGoalRunId(candidate.runId);
      return {
        ...base,
        phase,
        ...(isGoalPauseReason(candidate.pauseReason) ? { pauseReason: candidate.pauseReason } : {}),
        ...(runId ? { runId } : {}),
      };
    }
    // Lenient like progress: a malformed question drops the question, never the goal.
    return { ...base, ...driven, phase, ...decodeGoalWaitDetail(candidate) };
  }
  if (phase === "waiting") {
    if (hasTerminalField) return undefined;
    if (
      candidate.waitingFor !== "finite_background_work" ||
      typeof candidate.waitingSinceMs !== "number" ||
      !Number.isFinite(candidate.waitingSinceMs) ||
      candidate.waitingSinceMs < 0
    ) {
      return undefined;
    }
    const waitKind =
      candidate.waitKind === "background" || candidate.waitKind === "user"
        ? candidate.waitKind
        : undefined;
    return {
      ...base,
      ...(waitKind === "background" ? driven : {}),
      phase,
      waitingFor: "finite_background_work",
      waitingSinceMs: candidate.waitingSinceMs,
      ...(waitKind ? { waitKind } : {}),
      // Lenient like progress: a malformed question drops the question, never the goal.
      ...decodeGoalWaitDetail(candidate),
    };
  }
  if (phase === "terminal") {
    if (hasWaitingFields) return undefined;
    if (!candidate.terminal || typeof candidate.terminal !== "object") return undefined;
    const terminal = candidate.terminal as Record<string, unknown>;
    if (Object.keys(terminal).some((key) => key !== "reason" && key !== "atMs")) return undefined;
    const reasons = new Set<GoalLifecycleTerminalReason>([
      "completed",
      "cancelled",
      "user_cleared",
      "stop_blocks_exhausted",
      "token_budget_exhausted",
      "time_budget_exhausted",
      "max_turns_exhausted",
    ]);
    if (
      !reasons.has(terminal.reason as GoalLifecycleTerminalReason) ||
      typeof terminal.atMs !== "number" ||
      !Number.isFinite(terminal.atMs) ||
      terminal.atMs < 0
    ) {
      return undefined;
    }
    return {
      ...base,
      phase,
      terminal: { reason: terminal.reason as GoalLifecycleTerminalReason, atMs: terminal.atMs },
    };
  }
  return undefined;
}

export function waitGoalLifecycle(
  lifecycle: GoalLifecycleV1,
  nowMs = Date.now(),
  waitKind: GoalWaitKind = "background",
  detail?: GoalWaitDetail,
): GoalLifecycleV1 | undefined {
  if (lifecycle.phase !== "active") return undefined;
  // An open question carries over into the wait; a `user` wait's own detail replaces it.
  const { runId, question, driver, ...rest } = lifecycle;
  const carried =
    waitKind === "user" && detail ? decodeGoalWaitDetail(detail) : { runId, question };
  return {
    ...rest,
    phase: "waiting",
    updatedAtMs: nowMs,
    waitingSinceMs: nowMs,
    waitingFor: "finite_background_work",
    waitKind,
    // The work waited on belongs to this process; a wait for the user needs nobody.
    ...(waitKind === "background" ? { driver: currentGoalDriver(driver?.continues) } : {}),
    ...(carried.runId ? { runId: carried.runId } : {}),
    ...(carried.question ? { question: carried.question } : {}),
  };
}

/**
 * Replace the open question an active Goal or an open wait records (with the
 * run that asked) without restarting a wait; an empty `detail` clears both.
 */
export function withGoalWaitDetail(
  lifecycle: GoalLifecycleV1,
  detail: GoalWaitDetail,
): GoalLifecycleV1 {
  if (lifecycle.phase !== "waiting" && lifecycle.phase !== "active") return lifecycle;
  const { runId: _runId, question: _question, ...rest } = lifecycle;
  return { ...rest, ...decodeGoalWaitDetail(detail) } as GoalLifecycleV1;
}

/** Name the run a pause ended on its paused record; other phases are returned as they are. */
export function withGoalPauseRun(
  lifecycle: GoalLifecycleV1,
  runId: string | undefined,
): GoalLifecycleV1 {
  const decoded = decodeGoalRunId(runId);
  return lifecycle.phase === "paused" && decoded ? { ...lifecycle, runId: decoded } : lifecycle;
}

export function armGoalLifecycle(
  lifecycle: GoalLifecycleV1,
  nowMs = Date.now(),
): GoalLifecycleV1 | undefined {
  if (lifecycle.phase === "active") return lifecycle;
  if (lifecycle.phase !== "waiting") return undefined;
  const progress = settledGoalProgress(lifecycle, nowMs);
  const {
    waitingSinceMs: _waitingSinceMs,
    waitingFor: _waitingFor,
    waitKind: _waitKind,
    progress: _progress,
    driver: _driver,
    ...base
  } = lifecycle;
  // A question still open (not answered by whatever ended the wait) stays recorded.
  return { ...base, ...(progress ? { progress } : {}), phase: "active", updatedAtMs: nowMs };
}

export function terminateGoalLifecycle(
  lifecycle: GoalLifecycleV1,
  reason: GoalLifecycleTerminalReason,
  nowMs = Date.now(),
): GoalLifecycleV1 | undefined {
  if (lifecycle.phase === "terminal") return lifecycle;
  const progress = settledGoalProgress(lifecycle, nowMs);
  return {
    version: 1,
    goalId: lifecycle.goalId,
    revision: lifecycle.revision,
    config: lifecycle.config,
    ...(progress ? { progress } : {}),
    phase: "terminal",
    updatedAtMs: nowMs,
    terminal: { reason, atMs: nowMs },
  };
}

function nonNegativeSafeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function decodeGoalProgress(value: unknown): GoalProgress | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  const rounds = nonNegativeSafeInteger(candidate.rounds);
  const activeMs = nonNegativeSafeInteger(candidate.activeMs);
  return rounds === undefined || activeMs === undefined ? undefined : { rounds, activeMs };
}

function boundedSum(a: number, b: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, a + b);
}

/**
 * Settled progress, including an open background wait up to `nowMs`. A wait
 * whose process is gone counts only to what that process last recorded: the
 * time the app was closed is not goal time.
 */
export function settledGoalProgress(
  lifecycle: GoalLifecycleV1,
  nowMs = Date.now(),
): GoalProgress | undefined {
  const progress = lifecycle.progress;
  if (lifecycle.phase !== "waiting" || lifecycle.waitKind !== "background") return progress;
  const endMs = goalDriverAlive(lifecycle.driver) ? nowMs : lifecycle.updatedAtMs;
  const waitedMs = Math.max(0, Math.floor(endMs - lifecycle.waitingSinceMs));
  return {
    rounds: progress?.rounds ?? 0,
    activeMs: boundedSum(progress?.activeMs ?? 0, waitedMs),
  };
}

/**
 * Carry the previous record's settled progress into a rebuilt record of the
 * SAME goal identity (edit, pause/resume, re-arm). A different identity starts
 * from zero.
 */
export function carryGoalProgress(
  next: GoalLifecycleV1,
  previous: GoalLifecycleV1 | undefined,
  nowMs = Date.now(),
): GoalLifecycleV1 {
  if (!previous || previous.goalId !== next.goalId) return next;
  const progress = settledGoalProgress(previous, nowMs);
  // An edit during a run does not change which process drives it.
  const driver =
    next.phase === "active" && previous.phase === "active" && goalDriverAlive(previous.driver)
      ? previous.driver
      : undefined;
  if (!progress && !driver && !previous.closedQuestionKeys?.length) return next;
  return {
    ...next,
    ...(driver ? { driver } : {}),
    ...(progress ? { progress } : {}),
    ...(previous.closedQuestionKeys?.length
      ? { closedQuestionKeys: previous.closedQuestionKeys }
      : {}),
  };
}

/** Add one run's accounting delta. Background wait time is settled separately. */
export function addGoalProgress(
  lifecycle: GoalLifecycleV1,
  delta: { rounds?: number; activeMs?: number },
): GoalLifecycleV1 {
  const rounds = Math.max(0, Math.floor(delta.rounds ?? 0));
  const activeMs = Math.max(0, Math.floor(delta.activeMs ?? 0));
  if (rounds === 0 && activeMs === 0) return lifecycle;
  return {
    ...lifecycle,
    progress: {
      rounds: boundedSum(lifecycle.progress?.rounds ?? 0, rounds),
      activeMs: boundedSum(lifecycle.progress?.activeMs ?? 0, activeMs),
    },
  };
}

/** What a client needs to render goal-level progress and a live clock. */
export interface GoalProgressSnapshot extends GoalProgress {
  /** Epoch ms the clock has been running since (a background wait a live process holds). */
  runningSinceMs?: number;
}

/**
 * Undefined while the goal has no settled accounting yet (a goal from before
 * accounting existed, or one whose first run has not ended): unknown history
 * is reported as unknown, never as zero.
 */
export function goalProgressSnapshot(lifecycle: GoalLifecycleV1): GoalProgressSnapshot | undefined {
  const progress = lifecycle.progress;
  if (!progress) return undefined;
  if (lifecycle.phase !== "waiting" || lifecycle.waitKind !== "background") return { ...progress };
  return goalDriverAlive(lifecycle.driver)
    ? { ...progress, runningSinceMs: lifecycle.waitingSinceMs }
    : settledGoalProgress(lifecycle);
}

/** A forced stop outcome for a Goal run. Some outcomes intentionally preserve the Goal. */
export type GoalTerminationReason =
  | "stop_blocks_exhausted"
  | "token_budget_exhausted"
  | "time_budget_exhausted"
  | "max_turns_exhausted"
  | "judge_prompt_too_large";

/** Outcomes that permanently close one concrete persisted Goal instance. */
export type PersistedGoalTerminationReason =
  | Exclude<GoalTerminationReason, "judge_prompt_too_large">
  | "completed"
  | "cancelled"
  | "user_cleared";

/**
 * Persisted terminal marker used to prevent a stale whole-state writer from
 * making a completed, cancelled, or exhausted goal armable again.
 * `goalId` is the authoritative instance identity. `objective + setAtMs` is
 * retained only for pre-goalId state compatibility; `terminatedAtMs` orders
 * the legacy single-marker view while goalTerminals preserves the identity set.
 */
export interface GoalTerminal {
  /** Identity of the concrete goal instance that reached a terminal state. */
  goalId?: string;
  /** Goal control revision that reached the terminal state. */
  revision?: number;
  objective: string;
  setAtMs?: number;
  reason: PersistedGoalTerminationReason;
  terminatedAtMs?: number;
}

/** True only when both values identify the same concrete goal instance. */
export function isSameGoalInstance(
  left: Pick<GoalConfig, "goalId" | "objective" | "setAtMs"> | undefined,
  right: Pick<GoalConfig, "goalId" | "objective" | "setAtMs"> | undefined,
): boolean {
  if (!left || !right) return false;
  if (left.goalId !== undefined || right.goalId !== undefined) {
    return !!left.goalId && left.goalId === right.goalId;
  }
  return left.objective === right.objective && left.setAtMs === right.setAtMs;
}

/** Same concrete goal and same edit/pause/resume revision. */
export function isSameGoalVersion(
  left: Pick<GoalConfig, "goalId" | "objective" | "setAtMs" | "revision"> | undefined,
  right: Pick<GoalConfig, "goalId" | "objective" | "setAtMs" | "revision"> | undefined,
): boolean {
  return (
    isSameGoalInstance(left, right) &&
    Math.max(1, Math.floor(left?.revision ?? 1)) === Math.max(1, Math.floor(right?.revision ?? 1))
  );
}

/** Bound stale-writer protection while retaining enough recent terminal identities. */
export const MAX_GOAL_TERMINALS = 64;

/**
 * Deterministic identity for a pre-goalId persisted goal. Two detached
 * snapshots of the same session/legacy signature must migrate to the same id.
 */
export function deriveLegacyGoalId(
  sessionId: string,
  goal: Pick<
    GoalConfig,
    "objective" | "setAtMs" | "tokenBudget" | "timeBudgetMs" | "maxTurns" | "maxStopBlocks"
  >,
): string {
  const signature = JSON.stringify([
    sessionId,
    goal.objective.trim(),
    goal.setAtMs ?? null,
    goal.tokenBudget ?? null,
    goal.timeBudgetMs ?? null,
    goal.maxTurns ?? null,
    goal.maxStopBlocks ?? null,
  ]);
  return `legacy-${createHash("sha256").update(signature).digest("hex")}`;
}

/** Merge terminal identities oldest→newest, dedupe by instance, and cap growth. */
export function mergeGoalTerminals(
  ...sources: Array<GoalTerminal | readonly GoalTerminal[] | undefined>
): GoalTerminal[] {
  const merged = new Map<string, { terminal: GoalTerminal; order: number }>();
  let order = 0;
  for (const source of sources) {
    const terminals = Array.isArray(source) ? source : source ? [source] : [];
    for (const terminal of terminals) {
      if (!terminal || typeof terminal.objective !== "string") continue;
      const key = terminal.goalId
        ? `id:${terminal.goalId}:rev:${terminal.revision ?? 1}`
        : `legacy:${terminal.objective}\0${terminal.setAtMs ?? ""}`;
      const existing = merged.get(key);
      const incomingAt = terminal.terminatedAtMs ?? Number.NEGATIVE_INFINITY;
      const existingAt = existing?.terminal.terminatedAtMs ?? Number.NEGATIVE_INFINITY;
      if (!existing || incomingAt >= existingAt) {
        merged.set(key, { terminal, order: existing?.order ?? order });
      }
      order++;
    }
  }
  return [...merged.values()]
    .sort((left, right) => {
      const leftAt = left.terminal.terminatedAtMs ?? Number.NEGATIVE_INFINITY;
      const rightAt = right.terminal.terminatedAtMs ?? Number.NEGATIVE_INFINITY;
      return leftAt - rightAt || left.order - right.order;
    })
    .slice(-MAX_GOAL_TERMINALS)
    .map(({ terminal }) => terminal);
}

/** Whether this concrete goal is present in the bounded terminal identity set. */
export function isGoalTerminated(
  goal: GoalConfig | undefined,
  terminals: readonly GoalTerminal[] | undefined,
  latest?: GoalTerminal,
): boolean {
  if (!goal) return false;
  return mergeGoalTerminals(terminals, latest).some((terminal) => {
    if (goal.goalId) {
      return terminal.goalId === goal.goalId && (terminal.revision ?? 1) === (goal.revision ?? 1);
    }
    // A legacy detached snapshot has no goalId. Compare its historical
    // objective+setAt signature even when the terminal was recorded after the
    // live instance was migrated to a UUID. Newly armed goals always have an
    // id, so this fallback cannot suppress a genuine new instance.
    return goal.objective === terminal.objective && goal.setAtMs === terminal.setAtMs;
  });
}

/** Record one terminal identity on a state-like holder without losing prior identities. */
export function recordGoalTerminal(
  state: { goalTerminal?: GoalTerminal; goalTerminals?: GoalTerminal[] },
  goal: GoalConfig,
  reason: PersistedGoalTerminationReason,
  terminatedAtMs = Date.now(),
): GoalTerminal {
  const goalId = goal.goalId ?? randomUUID();
  goal.goalId = goalId;
  const revision = goal.revision ?? 1;
  goal.revision = revision;
  const terminal: GoalTerminal = {
    goalId,
    revision,
    objective: goal.objective,
    setAtMs: goal.setAtMs,
    reason,
    terminatedAtMs,
  };
  state.goalTerminals = mergeGoalTerminals(state.goalTerminals, state.goalTerminal, terminal);
  state.goalTerminal = terminal;
  return terminal;
}

/**
 * Default consecutive-stop-block cap for goal runs. The real safety net for an
 * unattended goal is the token/time budget + maxTurns; this cap only stops a
 * goal that the judge keeps re-blocking with NO progress between blocks. 8 was
 * too tight — a complex goal can legitimately get "not yet" several times while
 * advancing — so we allow a generous streak before declaring it stuck.
 */
export const GOAL_DEFAULT_MAX_STOP_BLOCKS = 25;

/**
 * Consecutive-stop-block cap for NON-goal (interactive) runs. The 25-block goal
 * default is far too loose for a plain interactive session: a plugin `on_stop`
 * hook that keeps returning continueSession would loop 25× before the backstop
 * bites (~3× the model calls). Non-goal runs fall back to this tighter cap —
 * the historical value before the goal feature raised the goal-mode default.
 */
export const INTERACTIVE_DEFAULT_MAX_STOP_BLOCKS = 8;

/**
 * Resolve the consecutive-stop-block cap for a run. Precedence:
 *   1. explicit `configMaxStopBlocks` (engine/caller override)
 *   2. `goal.maxStopBlocks`
 *   3. GOAL_DEFAULT_MAX_STOP_BLOCKS when a goal is active,
 *      INTERACTIVE_DEFAULT_MAX_STOP_BLOCKS otherwise (don't leak the loose goal
 *      cap onto plain interactive runs — see B3 in the redesign doc).
 * Pure + injectable so engine and tests agree.
 */
export function resolveMaxStopBlocks(
  configMaxStopBlocks: number | undefined,
  goal: GoalConfig | undefined,
): number {
  const configLimit = positiveSafeInteger(configMaxStopBlocks);
  if (configLimit !== undefined) return configLimit;
  const goalLimit = positiveSafeInteger(goal?.maxStopBlocks);
  if (goalLimit !== undefined) return goalLimit;
  return goal ? GOAL_DEFAULT_MAX_STOP_BLOCKS : INTERACTIVE_DEFAULT_MAX_STOP_BLOCKS;
}

/**
 * Turn ceiling applied when a goal is active and neither the GoalConfig nor
 * the engine config set an explicit maxTurns. Higher than the interactive
 * default (100) because goal runs are unattended and the stop-hook keeps the
 * loop going until the objective is met — the real safety backstops are the
 * token/time budgets and maxStopBlocks, not this ceiling. A round 300 gives
 * long goals room while still bounding a pathological loop.
 */
export const GOAL_DEFAULT_MAX_TURNS = 300;

/**
 * Coerce a raw goal input into a normalized GoalConfig, or undefined when
 * there is effectively no goal (empty objective). Drops non-positive
 * budgets (0 / negative → "no limit", same as absent).
 */
export function normalizeGoal(raw: string | GoalConfig | undefined): GoalConfig | undefined {
  if (raw == null) return undefined;
  const obj: GoalConfig = typeof raw === "string" ? { objective: raw } : { ...raw };
  const objective = (obj.objective ?? "").trim();
  if (!objective) return undefined;
  const out: GoalConfig = { objective };
  if (typeof obj.goalId === "string" && obj.goalId.trim()) out.goalId = obj.goalId;
  const revision = positiveSafeInteger(obj.revision);
  if (revision !== undefined) out.revision = revision;
  if (obj.paused === true) out.paused = true;
  if (positiveSafeNumber(obj.tokenBudget)) out.tokenBudget = obj.tokenBudget;
  if (positiveSafeNumber(obj.timeBudgetMs)) out.timeBudgetMs = obj.timeBudgetMs;
  const maxTurns = positiveSafeInteger(obj.maxTurns);
  if (maxTurns !== undefined) out.maxTurns = maxTurns;
  const maxStopBlocks = positiveSafeInteger(obj.maxStopBlocks);
  if (maxStopBlocks !== undefined) out.maxStopBlocks = maxStopBlocks;
  // Preserve a positive goal-set timestamp so a resumed/inherited goal keeps
  // the anchor for relative deadlines. Non-positive/junk is dropped, matching
  // the budget fields (a bogus anchor is worse than none).
  if (positiveSafeInteger(obj.setAtMs) !== undefined) out.setAtMs = obj.setAtMs;
  return out;
}

/**
 * Decide the goal-set timestamp (setAtMs) to persist when a send supplies an
 * explicit goal. Pure so the engine and tests agree on the anchor rule:
 *   - A NEW or CHANGED objective → stamp `nowMs` (the user just expressed a
 *     fresh goal; any relative deadline in it is anchored to now).
 *   - The SAME objective continuing (bare re-send inheriting the stored goal) →
 *     keep the stored anchor, so a re-send doesn't silently move the deadline.
 *     Falls back to `nowMs` if the stored goal predates this field.
 * `stored` is the previously-persisted active goal (or undefined for the first
 * goal on a session).
 */
export function resolveGoalSetAt(
  explicitObjective: string,
  stored: GoalConfig | undefined,
  nowMs: number,
): number {
  const sameGoalContinues = !!stored && stored.objective === explicitObjective;
  return sameGoalContinues ? (stored!.setAtMs ?? nowMs) : nowMs;
}

/** Interactive (no-goal) turn ceiling — a single prompt rarely needs more. */
export const INTERACTIVE_DEFAULT_MAX_TURNS = 100;

/**
 * Resolve the turn ceiling for a run, honoring goal mode.
 *
 * Precedence (first defined wins):
 *   1. `configMaxTurns` — an explicit engine/caller override (always wins).
 *   2. `goal.maxTurns`  — a per-goal cap from the GoalConfig.
 *   3. `GOAL_DEFAULT_MAX_TURNS` when a goal is active (raise the unattended
 *      ceiling above the interactive default).
 *   4. `INTERACTIVE_DEFAULT_MAX_TURNS` otherwise.
 *
 * Pure + injectable so the engine and tests agree on the rule.
 */
export function resolveMaxTurns(
  configMaxTurns: number | undefined,
  goal: GoalConfig | undefined,
): number {
  const configLimit = positiveSafeInteger(configMaxTurns);
  if (configLimit !== undefined) return configLimit;
  if (goal) return positiveSafeInteger(goal.maxTurns) ?? GOAL_DEFAULT_MAX_TURNS;
  return INTERACTIVE_DEFAULT_MAX_TURNS;
}

/**
 * How close a run is to either hard ceiling. Both maxTurns and maxStopBlocks
 * can force-stop a goal, so the "approaching limit" UX must watch BOTH — the
 * old code only watched maxTurns (turnsRemaining===2), but a re-blocked goal
 * almost always hits the much-tighter stop-block cap first. See redesign doc.
 */
export interface LimitProximity {
  /** Turns left before maxTurns (maxTurns - turnCount). */
  turnsRemaining: number;
  /** Consecutive blocks left before maxStopBlocks (cap - stopBlockCount). */
  stopBlocksRemaining: number;
  /** True when EITHER dimension is within its approach threshold. */
  approaching: boolean;
  /** Which ceiling is closest — drives UI copy and the extend default. */
  nearest: "turns" | "stopBlocks";
}

/** Warn when this many turns (or fewer) remain before maxTurns. */
export const APPROACH_TURNS = 5;
/** Warn when this many consecutive blocks (or fewer) remain before the cap. */
export const APPROACH_STOP_BLOCKS = 3;

/**
 * Compute proximity to the two stop ceilings. Pure so turn-loop and tests
 * agree. `nearest` favors stopBlocks when both are near, because the stop-block
 * cap (default 25) is reached far sooner than maxTurns (default 300) for a
 * goal the judge keeps re-blocking — it's the limit that actually bites.
 */
export function limitProximity(
  turnCount: number,
  maxTurns: number,
  stopBlockCount: number,
  maxStopBlocks: number,
): LimitProximity {
  const turnsRemaining = maxTurns - turnCount;
  const stopBlocksRemaining = maxStopBlocks - stopBlockCount;
  const turnsNear = turnsRemaining <= APPROACH_TURNS;
  const blocksNear = stopBlocksRemaining <= APPROACH_STOP_BLOCKS;
  return {
    turnsRemaining,
    stopBlocksRemaining,
    approaching: turnsNear || blocksNear,
    nearest: blocksNear ? "stopBlocks" : "turns",
  };
}

export interface GoalExtension {
  addTurns?: number;
  addTokenBudget?: number;
  addTimeBudgetMs?: number;
  /** Raise the consecutive-stop-block cap — the limit that usually bites. */
  addStopBlocks?: number;
  /** Names one request. A run that already took it only answers with its limits. */
  operationId?: string;
}

/**
 * Compute the new turn ceiling + goal budgets after a mid-run extension
 * (TODO 3.1). Pure so the TurnLoop and tests agree on the arithmetic:
 *   - addTurns bumps the maxTurns ceiling (floored, positive only).
 *   - addTokenBudget/addTimeBudgetMs raise the goal's caps. When a cap was
 *     previously unset ("unlimited"), we seed it from CURRENT USAGE before
 *     adding — `tokensUsed` for tokens, `elapsedMs` for time — so extending an
 *     unbounded run sets a fresh cap ABOVE current usage rather than below it.
 *     (Seeding time from 0 was bug B1: a long-running unbounded goal would get
 *     a cap below its elapsed time and force-stop immediately on extend.)
 *   - addStopBlocks is handled by the caller (TurnLoop.extend) against the live
 *     config, not here, since it isn't part of the goal budget shape.
 * `tokensUsed`/`elapsedMs` are the tracker's running totals (used only to seed
 * unset caps). Returns the resulting limits; never mutates its inputs.
 */
export function applyGoalExtension(
  currentMaxTurns: number,
  goal: GoalConfig | undefined,
  tokensUsed: number,
  elapsedMs: number,
  ext: GoalExtension,
): { maxTurns: number; tokenBudget?: number; timeBudgetMs?: number } {
  let maxTurns = currentMaxTurns;
  maxTurns = extendGoalLimit(maxTurns, ext.addTurns);
  let tokenBudget = goal?.tokenBudget;
  let timeBudgetMs = goal?.timeBudgetMs;
  if (goal) {
    if (positiveSafeInteger(ext.addTokenBudget) !== undefined) {
      tokenBudget = extendGoalLimit(tokenBudget ?? tokensUsed, ext.addTokenBudget);
    }
    if (positiveSafeInteger(ext.addTimeBudgetMs) !== undefined) {
      // Seed an unset cap from elapsed time (not 0), mirroring the token branch,
      // so the new cap lands above current usage. Fixes B1.
      timeBudgetMs = extendGoalLimit(timeBudgetMs ?? elapsedMs, ext.addTimeBudgetMs);
    }
  }
  return { maxTurns, tokenBudget, timeBudgetMs };
}

export interface GoalBudgetTracker {
  goal: GoalConfig;
  /** Wall-clock start (ms epoch), captured at run start. */
  startedAtMs: number;
  /** Accumulated total tokens (prompt + completion) across all turns. */
  tokensUsed: number;
}

/** Create a run-scoped tracker. `nowMs` is injected for testability. */
export function createGoalBudgetTracker(goal: GoalConfig, nowMs: number): GoalBudgetTracker {
  return { goal, startedAtMs: nowMs, tokensUsed: 0 };
}

/** Add this turn's token usage to the running total. */
export function recordGoalUsage(tracker: GoalBudgetTracker, turnTokens: number): void {
  if (positiveSafeInteger(turnTokens) !== undefined) {
    tracker.tokensUsed = extendGoalLimit(tracker.tokensUsed, turnTokens);
  }
}

/**
 * Has the run exceeded any configured budget? `nowMs` is injected so callers
 * pass the current clock (and tests pass a fixed value).
 */
export function goalBudgetExceeded(tracker: GoalBudgetTracker, nowMs: number): boolean {
  return goalBudgetTerminationReason(tracker, nowMs) !== undefined;
}

/** Identify which goal budget forced termination, preserving token-first precedence. */
export function goalBudgetTerminationReason(
  tracker: GoalBudgetTracker,
  nowMs: number,
): Extract<GoalTerminationReason, "token_budget_exhausted" | "time_budget_exhausted"> | undefined {
  const { tokenBudget, timeBudgetMs } = tracker.goal;
  if (typeof tokenBudget === "number" && tracker.tokensUsed > tokenBudget) {
    return "token_budget_exhausted";
  }
  if (typeof timeBudgetMs === "number" && nowMs - tracker.startedAtMs > timeBudgetMs) {
    return "time_budget_exhausted";
  }
  return undefined;
}
