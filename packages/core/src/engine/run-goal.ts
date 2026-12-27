/**
 * Run goal — persistent-goal resolution (explicit > stored > config default),
 * arming the GoalStopHook for the run, and the terminal-outcome applier.
 * Engine keeps ownership of its active-goal slots via GoalRunSlots.
 */
import { randomUUID } from "node:crypto";
import type { StreamCallback, TokenUsage } from "../types.js";
import {
  normalizeGoal,
  assertGoalContinuation,
  resolveGoalSetAt,
  goalConfigFromLifecycle,
  goalBlocksAutomaticContinuation,
  isGoalLifecycleCurrent,
  isSameGoalVersion,
  driveGoalLifecycle,
  releaseGoalDriver,
  type GoalConfig,
  type GoalTerminationReason,
  type PersistedGoalTerminationReason,
} from "../goal/lifecycle.js";
import { GoalProgressMeter } from "../goal/progress-meter.js";
import { createGoalStopHook, type GoalJudgeRuntimeContext } from "../hooks/goal-stop-hook.js";
import type { HookRegistry } from "../hooks/registry.js";
import type { LLMClientBase } from "../llm/client-base.js";
import { logger } from "../logging/logger.js";
import type {
  GoalTerminalSaveOutcome,
  SessionBundle,
  SessionManager,
} from "../session/session-manager.js";
import type { TurnLoop } from "./turn-loop.js";
import type { EngineConfig } from "./types.js";
import type { EngineRunOptions } from "./run-types.js";

/** A durable user control refused a synthetic run before provider dispatch. */
export class GoalContinuationHeld extends Error {
  constructor(
    message: string,
    readonly retryGoalId?: string,
  ) {
    super(message);
  }
}

export type GoalStopHookHandler = ReturnType<typeof createGoalStopHook>;

export interface GoalRunSlots {
  getActiveRuntimeGoal(): GoalConfig | null;
  setActiveRuntimeGoal(goal: GoalConfig | null): void;
  getActivePersistedRunGoal(): GoalConfig | null;
  setActivePersistedRunGoal(goal: GoalConfig | null): void;
  getActiveGoalHook(): GoalStopHookHandler | null;
  setActiveGoalHook(hook: GoalStopHookHandler | null): void;
  setActiveGoalHookAttached(attached: boolean): void;
}

/** Sync the run's borrowed goal identities and describe a mid-run user control. */
export function applyRunGoalUpdate(
  before: GoalConfig,
  next: GoalConfig,
  runtimeGoal: GoalConfig | null,
  persistedRunGoal: GoalConfig | null,
): string | undefined {
  const objectiveChanged = before.objective !== next.objective;
  const resumed = before.paused === true;
  for (const goal of [runtimeGoal, persistedRunGoal]) {
    if (!goal) continue;
    Object.assign(goal, next);
    if (next.paused !== true) delete goal.paused;
  }
  return objectiveChanged
    ? `目标已编辑。新的目标：${next.objective}`
    : resumed
      ? `目标已恢复：${next.objective}`
      : undefined;
}

/** Preserve the caller's version through setup, including the distinction between null and omitted. */
export function captureRunGoalWrite(manager: SessionManager, options: EngineRunOptions) {
  const base =
    options.mobileGoalBase !== undefined
      ? options.mobileGoalBase
      : options.sessionInputToken
        ? options.goalContinuation
        : undefined;
  if (base === undefined) return undefined;
  const id = options.sessionId;
  if (
    !id ||
    options.disableGoal ||
    (options.mobileGoalBase !== undefined && !normalizeGoal(options.goal))
  )
    throw Error("Invalid mobile Goal input");
  if (base === null && !manager.exists(id)) return undefined; // New draft binds at creation.
  return manager.captureGoalWrite(id, base);
}

type StartupGoal = SessionBundle["state"]["goalLifecycle"];

function assertStartupGoal(opened: StartupGoal, current: StartupGoal) {
  if (goalBlocksAutomaticContinuation(current)) {
    throw new GoalContinuationHeld(
      "Goal is paused or waiting for the user's reply; automatic continuation held",
    );
  }
  // Clearing keeps the goal id AND revision. Its terminal phase is a fence too.
  if (
    opened?.goalId !== current?.goalId ||
    opened?.revision !== current?.revision ||
    (opened?.phase === "terminal") !== (current?.phase === "terminal")
  ) {
    throw new GoalContinuationHeld(
      "Goal changed during initialization; retry with the current Goal version",
      current && opened?.goalId === current.goalId && isGoalLifecycleCurrent(current)
        ? current.goalId
        : undefined,
    );
  }
}

/** Recheck the prepared version on every CAS attempt. Only the winning state
 * lease may append a marker. The journal takes its own lease after we return. */
export function commitRunInput(
  manager: SessionManager,
  { session, runId, pendingSummary }: import("./run-session-open.js").OpenedRunSession,
  prepared: StartupGoal,
  options: EngineRunOptions,
) {
  manager.updateSessionRunState(
    session.state.sessionId,
    runId,
    (latest) => {
      if (options.injected) assertStartupGoal(prepared, latest.goalLifecycle);
      else if (
        options.goalWrite &&
        (prepared?.goalId !== latest.goalLifecycle?.goalId ||
          prepared?.revision !== latest.goalLifecycle?.revision ||
          latest.goalLifecycle?.phase !== "active")
      )
        throw Error("Goal changed before input admission. Refresh the session.");
      return pendingSummary && latest.summary === undefined ? { summary: pendingSummary } : {};
    },
    () => {
      options.signal?.throwIfAborted();
      session.transcript.admitRunInput(runId);
      session.transcript.sync();
    },
  );
}

/** engine.ts:explicit/stored/fallback 归一化 + 持久化 + goal_set 事件。 */
export function resolveRunGoal(args: {
  options: EngineRunOptions | undefined;
  session: SessionBundle;
  sessionManager: Pick<SessionManager, "saveActiveGoal" | "readSessionState" | "updateActiveGoal">;
  configGoal: EngineConfig["goal"];
  isSubAgent: boolean;
  sid: string;
  onStream: StreamCallback | undefined;
}): { normalizedGoal: GoalConfig | undefined; persistedRunGoal: GoalConfig | undefined } {
  const { options, session, sessionManager, configGoal, isSubAgent, sid, onStream } = args;
  const condition = options?.goalWrite && { ...options.goalWrite, runId: session.state.runId };
  if (options?.mobileGoalBase !== undefined && !condition)
    throw Error("Missing Goal write condition");
  const goalDisabled = options?.disableGoal === true;
  const explicitGoal = goalDisabled ? undefined : normalizeGoal(options?.goal);
  // Initialization hooks and provider setup can yield after opening the bundle.
  // Read the complete lifecycle (including user wait and terminal tombstones),
  // without adopting a stateRevision that would authorize stale whole-state saves.
  const openedLifecycle = session.state.goalLifecycle;
  const latest = sessionManager.readSessionState(sid);
  if (!latest) throw new Error(`Cannot read Goal lifecycle for session ${sid}`);
  session.state.goalLifecycle = latest.goalLifecycle;
  const storedLifecycle = latest.goalLifecycle;
  if (!goalDisabled && options?.injected) assertStartupGoal(openedLifecycle, storedLifecycle);
  let storedGoal =
    !goalDisabled &&
    isSubAgent !== true &&
    storedLifecycle &&
    isGoalLifecycleCurrent(storedLifecycle)
      ? goalConfigFromLifecycle(storedLifecycle)
      : undefined;
  assertGoalContinuation(options?.goalContinuation, storedGoal, options?.goal, goalDisabled);
  const questionKey = options?.goalContinuation?.questionKey;
  if (questionKey !== undefined && (
    storedLifecycle?.phase !== "waiting" || storedLifecycle.waitKind !== "user" ||
    !storedLifecycle.question?.text || storedLifecycle.question.answer ||
    questionKey !== JSON.stringify([
      storedLifecycle.goalId, storedLifecycle.revision, storedLifecycle.question.text,
    ])
  )) throw Error("Goal question is no longer open. Refresh the session.");
  // A scheduled prompt or message from another Session may run its own turn.
  // It cannot answer a question addressed to the user or inherit a fallback goal.
  if (
    (options?.trigger ?? "user") !== "user" &&
    !explicitGoal &&
    !condition &&
    !options?.goalContinuation &&
    goalBlocksAutomaticContinuation(storedLifecycle)
  ) {
    return { normalizedGoal: undefined, persistedRunGoal: undefined };
  }
  // A direct user reply can resume a stopped goal.
  if (
    storedGoal?.paused &&
    !explicitGoal &&
    !condition &&
    !options?.injected &&
    (options?.trigger ?? "user") === "user"
  ) {
    const resumed = sessionManager.updateActiveGoal(sid, {
      paused: false,
      expectedGoalId: storedGoal.goalId,
      expectedRevision: storedGoal.revision,
    });
    if (resumed) {
      session.state.goalLifecycle = resumed.state.goalLifecycle;
      storedGoal = resumed.goal;
      onStream?.({
        type: "goal_updated",
        goalId: storedGoal.goalId,
        revision: storedGoal.revision,
        objective: storedGoal.objective,
        paused: false,
        ...(storedGoal.setAtMs ? { setAtMs: storedGoal.setAtMs } : {}),
      });
    }
  }
  if (
    storedGoal &&
    !explicitGoal &&
    (condition || session.state.goalLifecycle?.phase === "waiting") &&
    !sessionManager.saveActiveGoal(session.state, storedGoal, {
      ...(condition && { condition }),
      expectedGoalId: storedGoal.goalId,
      expectedRevision: storedGoal.revision ?? 1,
    })
  ) {
    if (condition) throw Error("Goal changed or could not be saved. Refresh the session.");
    const current = sessionManager.readSessionState(sid);
    if (options?.injected && goalBlocksAutomaticContinuation(current?.goalLifecycle))
      throw new GoalContinuationHeld(
        "Goal is paused or waiting for the user's reply; automatic continuation held",
      );
    throw new Error(
      `Failed to arm waiting goal for session ${sid}; retry with the current Goal version`,
    );
  }
  if (explicitGoal && isSubAgent !== true) {
    // Supplying a goal on a run is an explicit arm/resume operation.
    delete explicitGoal.paused;
    const replaced = !!storedGoal && storedGoal.objective !== explicitGoal.objective;
    // Stamp WHEN this goal was set so the judge can anchor relative deadlines
    // ("做到3点") to the set time, not "now" — else once the clock passes the
    // deadline the judge could read "3点" as tomorrow's and never stop. A new
    // or changed objective gets a fresh stamp; re-sending the SAME objective
    // keeps the original anchor (the goal continues, the user didn't restate a
    // new deadline). User input never carries setAtMs, so we set it here.
    const resolvedSetAt = resolveGoalSetAt(explicitGoal.objective, storedGoal, Date.now());
    explicitGoal.setAtMs = resolvedSetAt;
    explicitGoal.goalId = randomUUID();
    explicitGoal.revision = 1;
    if (
      !sessionManager.saveActiveGoal(session.state, explicitGoal, {
        ...(condition && { condition }),
        replaceCurrent: condition ? condition.base !== null : storedGoal !== undefined,
      })
    ) {
      if (condition)
        throw Error("Goal changed or could not be saved. Refresh the session before retrying.");
      throw new Error(`Failed to persist active goal for session ${sid}`);
    }
    onStream?.({
      type: "goal_set",
      goalId: explicitGoal.goalId,
      revision: explicitGoal.revision,
      objective: explicitGoal.objective,
      replaced,
      setAtMs: explicitGoal.setAtMs,
    });
  }
  const fallbackGoal = goalDisabled ? undefined : normalizeGoal(configGoal);
  if (fallbackGoal && !fallbackGoal.goalId) fallbackGoal.goalId = randomUUID();
  if (fallbackGoal && !fallbackGoal.revision) fallbackGoal.revision = 1;
  const normalizedGoal =
    explicitGoal ??
    (storedGoal?.paused === true ? undefined : storedGoal) ??
    (fallbackGoal?.paused === true ? undefined : fallbackGoal);
  // Snapshot the persisted goal identity owned by THIS run. Terminal
  // cleanup compares against this immutable copy so an old run cannot
  // delete a replacement goal installed while it was finishing.
  const persistedRunGoal =
    normalizedGoal &&
    session.state.goalLifecycle &&
    isGoalLifecycleCurrent(session.state.goalLifecycle) &&
    isSameGoalVersion(goalConfigFromLifecycle(session.state.goalLifecycle), normalizedGoal)
      ? { ...normalizedGoal }
      : undefined;
  return { normalizedGoal, persistedRunGoal };
}

/** engine.ts:GoalStopHook 创建 + 注册 + 槽位登记。 */
export function armRunGoalHook(args: {
  slots: GoalRunSlots;
  hooks: Pick<HookRegistry, "register">;
  llmClient: LLMClientBase;
  isSubAgent: boolean;
  normalizedGoal: GoalConfig | undefined;
  persistedRunGoal: GoalConfig | undefined;
  session: SessionBundle;
  sessionManager: Pick<SessionManager, "markGoalWaiting" | "readActiveGoal">;
  persistGoalTerminal: (
    state: SessionBundle["state"],
    goal: GoalConfig,
    reason: PersistedGoalTerminationReason,
  ) => boolean;
  getJudgeContext: () => GoalJudgeRuntimeContext | undefined;
  recordGoalJudgeUsage: (
    usage: TokenUsage | undefined,
  ) => ReturnType<TurnLoop["recordGoalJudgeUsage"]>;
}): GoalStopHookHandler | null {
  const {
    slots,
    hooks,
    llmClient,
    isSubAgent,
    normalizedGoal,
    persistedRunGoal,
    session,
    sessionManager,
    persistGoalTerminal,
    getJudgeContext,
    recordGoalJudgeUsage,
  } = args;
  let goalHookHandler: GoalStopHookHandler | null = null;
  if (isSubAgent !== true) {
    // Keep a dormant hook even when this ordinary run inherited a paused
    // persisted goal. A mid-run Resume can then arm Goal mode at the same
    // safe step boundary as Steer instead of waiting for another submit.
    slots.setActiveRuntimeGoal(normalizedGoal ?? null);
    slots.setActivePersistedRunGoal(persistedRunGoal ?? null);
    goalHookHandler = createGoalStopHook({
      goal: normalizedGoal,
      getGoal: () => slots.getActiveRuntimeGoal() ?? undefined,
      llm: llmClient,
      log: logger,
      getJudgeContext: () => getJudgeContext(),
      onJudgeUsage: (usage) => {
        // The provider records the billed request in llmClient.getUsage().
        // Judge input is auxiliary and never belongs to foreground cache metrics.
        // Charge the request even if an edit landed while the judge was
        // awaiting its response. Revision fencing suppresses the old
        // verdict, not the provider cost; otherwise repeated edits can
        // bypass the Goal hard budget.
        return recordGoalJudgeUsage(usage);
      },
      // Clear the persisted active goal the moment the judge says it's met,
      // so a later bare send doesn't re-inherit a satisfied goal. The hook
      // calls this from inside its met branch (single source of truth for
      // "goal achieved"); engine owns the persistence side-effect.
      onMet: () => {
        const runGoal = slots.getActivePersistedRunGoal() ?? persistedRunGoal;
        return runGoal ? persistGoalTerminal(session.state, runGoal, "completed") : true;
      },
      onWaiting: (kind, question) => {
        const runGoal = slots.getActivePersistedRunGoal() ?? persistedRunGoal;
        return !runGoal || sessionManager.markGoalWaiting(
          session.state, runGoal, kind,
          question ? { question: { text: question }, runId: session.state.runId } : undefined,
        );
      },
      // Re-read the persisted goal each turn so a mid-run 清除 (clearGoal
      // wrote state.json but this hook's frozen goal copy + the closure's
      // in-RAM session are untouched) actually stops the judge. Reads disk
      // via readActiveGoal — authoritative and independent of which session
      // instance the run closure holds.
      isGoalActive: (sid) => {
        const runtimeGoal = slots.getActiveRuntimeGoal();
        if (!runtimeGoal) return false;
        // A config-only Goal has no disk record to re-check.
        if (!slots.getActivePersistedRunGoal()) return true;
        const liveGoal = sessionManager.readActiveGoal(sid);
        return liveGoal?.paused !== true && isSameGoalVersion(liveGoal, runtimeGoal);
      },
    });
    if (normalizedGoal) {
      hooks.register("on_stop", goalHookHandler, 0, "goal-stop");
      slots.setActiveGoalHookAttached(true);
    } else {
      slots.setActiveGoalHookAttached(false);
    }
    // Expose for edit/pause/resume/delete mid-run. Already guarded by
    // isSubAgent above.
    slots.setActiveGoalHook(goalHookHandler);
  }
  return goalHookHandler;
}

/** engine.ts:goal 终态落盘 + 事件 + 钩子摘除(闭包工厂)。 */
export function createGoalTerminationApplier(args: {
  slots: GoalRunSlots;
  hooks: HookRegistry;
  session: SessionBundle;
  persistedRunGoal: GoalConfig | undefined;
  goalHookHandler: GoalStopHookHandler | null;
  persistGoalTerminalOutcome: (
    state: SessionBundle["state"],
    goal: GoalConfig,
    termination: PersistedGoalTerminationReason,
  ) => GoalTerminalSaveOutcome;
  readActiveGoal: (sid: string) => GoalConfig | undefined | null;
  /** Park the goal (active → waiting) when the stop-block cap pauses it. */
  markGoalWaiting: (
    state: SessionBundle["state"],
    goal: GoalConfig,
    kind: "background" | "user",
  ) => boolean;
  onStream: StreamCallback | undefined;
}): (termination: GoalTerminationReason | undefined, round: number | undefined) => void {
  const {
    slots,
    hooks,
    session,
    persistedRunGoal,
    goalHookHandler,
    persistGoalTerminalOutcome,
    readActiveGoal,
    markGoalWaiting,
    onStream,
  } = args;
  return (termination: GoalTerminationReason | undefined, round: number | undefined): void => {
    const runGoal = slots.getActivePersistedRunGoal() ?? persistedRunGoal;
    if (!termination || !runGoal) return;
    // Judge prompt overflow ends only this run. The objective is unfinished
    // and may be resumed after the user reduces fixed judge context, so it
    // must not get a terminal tombstone or be cleared from activeGoal.
    if (termination === "judge_prompt_too_large") return;
    // The stop-block cap pauses the goal instead of ending it: the user's
    // next message re-arms it (TurnLoop already announced the pause). If the
    // waiting write fails the goal simply stays active on disk, which a later
    // send re-arms the same way, so the failure is only logged.
    if (termination === "stop_blocks_exhausted") {
      // Only the user can resume a capped goal: its idle time does not count.
      if (!markGoalWaiting(session.state, runGoal, "user")) {
        logger.warn("goal.stop_block_cap_pause_persist_failed", {
          cat: "goal",
          sessionId: session.state.sessionId,
        });
      }
      return;
    }
    const outcome = persistGoalTerminalOutcome(session.state, runGoal, termination);
    if (outcome === "failed") {
      // No terminal event has been published. Re-assert the authoritative
      // active Goal in case another optimistic control changed the client.
      const authoritative = readActiveGoal(session.state.sessionId);
      if (authoritative) {
        onStream?.({
          type: "goal_updated",
          goalId: authoritative.goalId,
          revision: authoritative.revision,
          objective: authoritative.objective,
          paused: authoritative.paused === true,
        });
      }
      return;
    }
    if (outcome === "persisted") {
      // The durable terminal transition is the publication barrier: clients
      // must never observe an exhausted Goal that does not exist on disk.
      onStream?.({
        type: "goal_progress",
        goalId: runGoal.goalId,
        revision: runGoal.revision,
        status: "exhausted",
        round: round ?? 0,
      });
    }
    if (goalHookHandler) {
      hooks.unregister("on_stop", goalHookHandler);
      if (slots.getActiveGoalHook() === goalHookHandler) {
        slots.setActiveGoalHook(null);
        slots.setActiveGoalHookAttached(false);
        slots.setActiveRuntimeGoal(null);
        slots.setActivePersistedRunGoal(null);
      }
    }
  };
}

/**
 * Engine: the goal-level progress meter for one top-level run. The run's own
 * goal (if any) starts its clock now; a goal set mid-run starts on its first
 * marker. Bases come from the persisted lifecycle of the same goal identity.
 */
export function createRunGoalProgressMeter(
  sessionManager: Pick<SessionManager, "readGoalProgress">,
  sessionId: string,
  runGoal: GoalConfig | undefined,
): GoalProgressMeter {
  const meter = new GoalProgressMeter((goalId) => {
    const persisted = sessionManager.readGoalProgress(sessionId);
    return persisted?.goalId === goalId
      ? { rounds: persisted.rounds, activeMs: persisted.activeMs }
      : undefined;
  });
  if (runGoal?.goalId) meter.begin(runGoal.goalId);
  return meter;
}

/**
 * Record that this process drives the run's Goal, so a later one can tell a
 * run cut off by the process ending from one that ended or was stopped. A
 * headless run is one-shot: nothing may continue its Goal afterwards.
 */
export function driveRunGoal(
  sessionManager: Pick<SessionManager, "recordGoalProgress">,
  state: SessionBundle["state"],
  runGoal: GoalConfig | undefined,
  headless: boolean,
): void {
  if (runGoal?.goalId && !headless)
    sessionManager.recordGoalProgress(state, runGoal.goalId, {}, driveGoalLifecycle);
}

/**
 * Engine run teardown: persist the meter's per-goal deltas. Never throws.
 * The run no longer drives the Goal unless the process is exiting under it; a
 * wait on background work stays driven unless the user stopped the run.
 */
export function persistRunGoalProgress(
  meter: GoalProgressMeter | null,
  sessionManager: Pick<SessionManager, "recordGoalProgress">,
  state: SessionBundle["state"],
  end: { exiting?: boolean; stopped?: boolean } = {},
): void {
  if (!meter) return;
  for (const delta of meter.drain()) {
    try {
      if (
        !sessionManager.recordGoalProgress(state, delta.goalId, delta, (lifecycle) =>
          !end.exiting && (end.stopped || lifecycle.phase === "active")
            ? releaseGoalDriver(lifecycle)
            : lifecycle,
        )
      ) {
        logger.info("goal.progress_not_recorded", {
          cat: "goal",
          sessionId: state.sessionId,
          goalId: delta.goalId,
        });
      }
    } catch (error) {
      logger.warn("goal.progress_persist_failed", {
        cat: "goal",
        sessionId: state.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
