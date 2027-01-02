import { randomUUID } from "node:crypto";
import { EXTERNAL_RUNTIME_TARGET_CHANGED } from "./external-runtime-rpc.js";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core/extension";
import {
  type GoalConfig,
  goalGetPayload,
  isGoalWaitAbandoned,
  releaseGoalDriver,
} from "@cjhyy/code-shell-core/extension/host";
import {
  goalQuestionFullText,
  goalReplyKey,
  normalizeGoalQuestion,
  type GoalQuestion,
} from "@cjhyy/code-shell-core/browser/session";
import { persistedGoalQuestion } from "./external-runtime-goal-attention.js";
import { dlog } from "./log.js";

/**
 * Consecutive provider turns without progress (the same reply again, or a turn
 * that ran no tool) before the host stops driving the Goal. This is the only
 * limit a Goal has by default: there is no timer and no cap on turns, so a
 * Goal that keeps making progress, or waits on work that takes hours, is not
 * paused for it. A time, token or turn budget applies only when the Goal's
 * own configuration sets one.
 */
export const EXTERNAL_GOAL_DEFAULT_STOP_BLOCKS = 3;
export const EXTERNAL_GOAL_TOOLS = [
  "get_goal",
  "complete_goal",
  "cancel_goal",
  "wait_for_user",
  "wait_for_background",
] as const;

/** Whether a provider-reported tool name is one of the Goal controller tools. */
export function isExternalGoalToolName(toolName: string): boolean {
  const bare = toolName.slice(toolName.lastIndexOf("__") + 1).replace(/^_/u, "");
  return (EXTERNAL_GOAL_TOOLS as readonly string[]).includes(bare);
}

const sameQuestion = (text: string) => text.replace(/\s+/gu, " ").trim().toLowerCase();

/** A question's structure as `goal_progress.waitingForUserDetail` carries it. */
const questionStructure = (question: GoalQuestion) => ({
  level: question.level,
  ...(question.questions ? { questions: question.questions } : {}),
});
const questionDetail = (question: GoalQuestion) => ({
  waitingForUserDetail: questionStructure(question),
});

/**
 * A marker's question fields: `waitingForUser` once the Goal parked on the
 * question, `openQuestion` while it keeps running beside it.
 */
const questionFields = (question: GoalQuestion | undefined, parked: boolean) =>
  !question
    ? {}
    : parked
      ? { waitingForUser: question.text, ...questionDetail(question) }
      : { openQuestion: question.text, openQuestionDetail: questionStructure(question) };

/**
 * Turns in a row, after a question was asked, that run no work tool before
 * the Goal parks on it: the first one is reminded that only work independent
 * of the answer is left, the next one parks.
 */
export const EXTERNAL_GOAL_IDLE_TURNS_BEFORE_USER_PARK = 2;

/** Why a paused Goal is paused, as its lifecycle record persists it. */
type PersistedPauseReason = NonNullable<GoalConfig["pauseReason"]>;

/** Why a Goal paused; clients and notices read this, never the `gaps` text. */
export type ExternalGoalPauseReason = Extract<
  StreamEvent,
  { type: "goal_progress" }
>["pauseReason"] &
  string;

const PAUSE_TEXT: Record<ExternalGoalPauseReason, string> = {
  token_budget: "达到本轮 token 预算",
  time_budget: "达到本轮时间预算",
  turn_limit: "达到本轮自动继续次数上限",
  no_progress: "连续多轮没有新的进展",
  user_stop: "用户已停止本轮执行",
};

export interface ExternalGoalUpdate {
  objective?: string;
  paused?: boolean;
  expectedGoalId: string;
  expectedRevision: number;
}

export interface ExternalGoalExtension {
  addTurns?: number;
  addTokenBudget?: number;
  addTimeBudgetMs?: number;
  addStopBlocks?: number;
  /** Names one request, so asking again after a lost answer adds nothing. */
  operationId?: string;
}

export interface ExternalGoalRun {
  sessionId: string;
  goal: GoalConfig;
  startedAtMs: number;
  turns: number;
  tokensUsed: number;
  /** Provider turns this run may take; absent unless the Goal set a cap. */
  maxTurns?: number;
  maxStopBlocks: number;
  tokenBudget?: number;
  /** Wall-clock budget of this run; absent unless the Goal set one. */
  timeBudgetMs?: number;
  stopBlocks: number;
  /** The provider turn that just ended ran no work tool. */
  lastTurnIdle?: boolean;
  lastOutput?: string;
  stopped: boolean;
  /** Extension requests this run already took. */
  extensions?: Set<string>;
  /** End after the current provider turn without pausing (the user has input queued). */
  yieldRequested?: boolean;
  /** The provider was told to end its turn for the waiting input (`takeYieldNotice`). */
  yieldNoticeSent?: boolean;
  unreadUserReply?: { question: string; answer: string };
  confirmUserReplyDelivery?: () => void;
  /** The model called wait_for_user this turn (at most one question per turn). */
  askedThisTurn?: boolean;
  /**
   * The model re-asked its open question: nothing is left but the answer, so
   * the Goal parks on it when this turn ends.
   */
  parkForUser?: boolean;
  /** Turns in a row without a work tool while a question is open (see the park rule). */
  idleTurnsWithQuestion?: number;
  /** The model called wait_for_background this turn; park when the turn ends. */
  awaitingBackground?: boolean;
  /** The last continuation told the model background work is still running. */
  backgroundReminded?: boolean;
  /** Top-level work tool calls in the current provider turn. */
  turnToolCalls: number;
  /** complete_goal / cancel_goal ended the run (core's `goal_control_stop`). */
  settled?: "completed" | "cancelled";
  /** A budget or limit paused the Goal and ended the run (core's `limit_stop`). */
  limited?: true;
  /** Goal-level rounds/active time persisted before this run started. */
  progressBase: { rounds: number; activeMs: number };
  /** Frozen at pause/park/completion, even if the provider takes time to finish. */
  clockStoppedAtMs?: number;
}

/** Display-only description of finite work a parked Goal waits on. */
export interface ExternalGoalWaitingTask {
  id?: string;
  kind: string;
  label: string;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function sameVersion(left: GoalConfig | undefined, right: GoalConfig): boolean {
  return !!left && left.goalId === right.goalId && left.revision === right.revision;
}

/** Sent into a running Goal turn while a user message waits behind it. */
export const EXTERNAL_GOAL_YIELD_NOTICE =
  "[CodeShell] The user has sent a new message. It is delivered as your next turn, once this turn ends. Do not start new work: finish or safely stop the step you are on, then end this turn now with a one-line status. The Goal stays active and continues after the user's message.";

export function normalizeExternalGoalInput(raw: string | GoalConfig): GoalConfig {
  const value = typeof raw === "string" ? { objective: raw } : raw;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof value.objective !== "string" ||
    !value.objective.trim() ||
    value.objective.length > 64 * 1024
  ) {
    throw new Error("A non-empty, bounded goal objective is required");
  }
  const goal: GoalConfig = { objective: value.objective.trim() };
  for (const key of ["tokenBudget", "timeBudgetMs", "maxTurns", "maxStopBlocks"] as const) {
    if (value[key] !== undefined) {
      if (!positiveInteger(value[key])) throw new Error(`Invalid goal ${key}`);
      goal[key] = value[key];
    }
  }
  return goal;
}

/** Canonical persistence and version fences; no provider-specific state files. */
export class ExternalRuntimeGoals {
  private readonly runs = new Map<string, ExternalGoalRun>();
  /**
   * Questions the model is waiting on, per Session, until the user replies.
   * The waiting Goal's persisted record carries the same question, so one
   * asked before a restart is read back from it (`pending`).
   */
  private readonly pendingQuestions = new Map<string, GoalQuestion>();
  /** Sessions whose persisted question was already read back into `pendingQuestions`. */
  private readonly questionsRestored = new Set<string>();
  /** Sessions whose last resume ended a background wait nothing will answer any more. */
  private readonly lostWaits = new Set<string>();

  constructor(
    private readonly emit: (sessionId: string, event: StreamEvent) => void,
    private readonly now: () => number = Date.now,
    private readonly manager = new SessionManager(),
  ) {}

  captureWrite(sessionId: string, base: { goalId: string; revision: number } | null) {
    return this.manager.captureGoalWrite(sessionId, base);
  }

  read(sessionId: string): GoalConfig | undefined {
    return this.manager.readActiveGoal(sessionId);
  }

  /**
   * The agent/goalGet payload, plus the question the Goal waits on: a client
   * that reloads shows its reply banner from this when its replayed history
   * no longer holds the marker that asked.
   */
  get(sessionId: string) {
    const goal = this.read(sessionId);
    const question = goal ? this.pending(sessionId) : undefined;
    return {
      ...goalGetPayload(goal, goal ? this.liveProgress(sessionId, goal) : undefined),
      ...questionFields(question, this.isWaitingForUser(sessionId)),
    };
  }

  /** A reply is scoped to the concrete version the owner saw, including after reload. */
  lastUserReply(sessionId: string) {
    const lifecycle = this.manager.readSessionState(sessionId)?.goalLifecycle;
    if (lifecycle?.phase !== "active" && lifecycle?.phase !== "waiting") return undefined;
    const question = lifecycle.question;
    const answer = question?.answer;
    return question && answer?.revision === lifecycle.revision
      ? { question: question.text, answer: answer.text }
      : undefined;
  }

  /** Commit the choice without ending the active run or creating a second user turn. */
  answerOpenQuestion(run: ExternalGoalRun, key: string, text: string, replyRunId: string) {
    const id = run.sessionId;
    const question = this.pending(id);
    if (!this.isCurrent(run) || !question || key !== goalReplyKey(run.goal, question.text))
      throw new Error("This Goal question is no longer open.");
    if (!text.trim() || text.length > 64 * 1024) throw new Error("Invalid Goal answer.");
    const state = this.manager.readSessionState(id);
    const stored = state?.goalLifecycle;
    if (
      !state ||
      stored?.phase !== "active" ||
      stored.question?.answer ||
      stored.question?.text !== question.text ||
      !this.manager.setGoalQuestion(
        state,
        run.goal,
        {
          runId: stored.runId,
          question: { ...stored.question, answer: { revision: stored.revision, text } },
        },
        question.text,
        replyRunId,
      )
    )
      throw new Error("This Goal question is no longer open.");
    this.pendingQuestions.delete(id);
    run.parkForUser = false;
    run.awaitingBackground = false;
    run.idleTurnsWithQuestion = 0;
    run.unreadUserReply = { question: question.text, answer: text };
    this.emit(id, {
      type: "goal_progress",
      goalId: run.goal.goalId,
      revision: run.goal.revision,
      status: "not_met",
      ...this.progress(run, run.turns + 1),
    });
  }

  /**
   * Goal-level progress as of now. The persisted figures move only when a run
   * ends, and one run can span hours of automatic continuations: while it is
   * going, its own turns and clock are added to the base it started from.
   */
  private liveProgress(sessionId: string, goal: GoalConfig) {
    const persisted = this.manager.readGoalProgress(sessionId);
    const run = this.runs.get(sessionId);
    if (!run || !goal.goalId || run.goal.goalId !== goal.goalId) return persisted;
    return {
      ...persisted,
      goalId: goal.goalId,
      rounds: run.progressBase.rounds + run.turns,
      activeMs: run.progressBase.activeMs + this.elapsed(run),
    };
  }

  /** The open question of a Session: this process's, else the one its waiting Goal persisted. */
  private pending(sessionId: string): GoalQuestion | undefined {
    const known = this.pendingQuestions.get(sessionId);
    if (known || this.questionsRestored.has(sessionId)) return known;
    // Read once: from here on this process is the only writer of the question.
    this.questionsRestored.add(sessionId);
    const restored = persistedGoalQuestion(this.manager.readSessionState(sessionId));
    if (restored) this.pendingQuestions.set(sessionId, restored);

    return restored;
  }

  running(sessionId: string): ExternalGoalRun | undefined {
    return this.runs.get(sessionId);
  }

  /**
   * `userMessage`: this run carries a message somebody sent (typed, or passed
   * on by Mimi), not an automatic continuation. Such a message resumes a
   * stopped Goal, whatever stopped it, with fresh limits and through the same
   * revisioned control as an explicit Resume (as in the native engine).
   */
  start(
    sessionId: string,
    explicit?: string | GoalConfig,
    disabled = false,
    userMessage = false,
    condition?: ReturnType<SessionManager["captureGoalWrite"]>,
    resumePaused?: { goalId: string; revision: number },
  ) {
    if (disabled) return undefined;
    // Before the Goal is re-armed: that ends the wait whose record holds the question.
    this.pending(sessionId);
    let stored = this.read(sessionId);
    const changed = () =>
      Object.assign(new Error("Goal changed. Refresh the session."), {
        code: EXTERNAL_RUNTIME_TARGET_CHANGED,
      });
    if (
      resumePaused &&
      (!userMessage ||
        explicit !== undefined ||
        !stored?.paused ||
        stored.goalId !== resumePaused.goalId ||
        stored.revision !== resumePaused.revision)
    )
      throw changed();
    if (condition && explicit === undefined && (!stored || stored.paused))
      throw Error("Goal changed. Refresh the session.");
    if (
      userMessage &&
      explicit === undefined &&
      stored?.paused &&
      this.update(sessionId, {
        paused: false,
        expectedGoalId: stored.goalId!,
        expectedRevision: stored.revision!,
      }).updated
    ) {
      // The pause is over; a later pause of this Goal is judged afresh.
      this.manager.updateSessionState(sessionId, { lastCompletionKind: undefined });
      stored = this.read(sessionId);
    }
    if (
      resumePaused &&
      (!stored ||
        stored.paused ||
        stored.goalId !== resumePaused.goalId ||
        stored.revision !== resumePaused.revision + 1)
    )
      throw changed();
    let goal = stored;
    if (explicit !== undefined) {
      goal = normalizeExternalGoalInput(explicit);
      goal.goalId = randomUUID();
      goal.revision = 1;
      goal.setAtMs =
        stored?.objective === goal.objective ? (stored.setAtMs ?? this.now()) : this.now();
      const state = this.manager.readSessionState(sessionId);
      if (
        !state ||
        !this.manager.saveActiveGoal(state, goal, {
          replaceCurrent: condition ? condition.base !== null : !!stored,
          condition,
        })
      ) {
        if (condition) throw Error("Goal changed or could not be saved. Refresh the session.");
        throw new Error("Could not persist the external runtime goal");
      }
      this.forgetQuestions(sessionId);
      this.emit(sessionId, {
        type: "goal_set",
        goalId: goal.goalId,
        revision: goal.revision,
        objective: goal.objective,
        replaced: !!stored,
        setAtMs: goal.setAtMs,
      });
    }
    if (!goal || goal.paused) return undefined;
    if (explicit === undefined) {
      const state = this.manager.readSessionState(sessionId);
      if (
        !state ||
        !this.manager.saveActiveGoal(state, goal, {
          condition,
          expectedGoalId: goal.goalId,
          expectedRevision: goal.revision,
        })
      ) {
        if (condition) throw Error("Goal changed or could not be saved. Refresh the session.");
        throw new Error("Could not re-arm the external runtime goal");
      }
    }
    // Read after re-arming: a finished background wait is settled by then.
    const persisted = this.manager.readGoalProgress(sessionId);
    const run: ExternalGoalRun = {
      sessionId,
      goal: { ...goal },
      progressBase:
        persisted && persisted.goalId === goal.goalId
          ? { rounds: persisted.rounds, activeMs: persisted.activeMs }
          : { rounds: 0, activeMs: 0 },
      startedAtMs: this.now(),
      turns: 0,
      tokensUsed: 0,
      ...(goal.maxTurns !== undefined ? { maxTurns: goal.maxTurns } : {}),
      maxStopBlocks: goal.maxStopBlocks ?? EXTERNAL_GOAL_DEFAULT_STOP_BLOCKS,
      tokenBudget: goal.tokenBudget,
      ...(goal.timeBudgetMs !== undefined ? { timeBudgetMs: goal.timeBudgetMs } : {}),
      stopBlocks: 0,
      turnToolCalls: 0,
      stopped: false,
    };
    this.runs.set(sessionId, run);
    return run;
  }

  isCurrent(run: ExternalGoalRun): boolean {
    const current = this.read(run.sessionId);
    return (
      this.runs.get(run.sessionId) === run &&
      !run.stopped &&
      !current?.paused &&
      sameVersion(current, run.goal)
    );
  }

  stop(sessionId: string): void {
    const run = this.runs.get(sessionId);
    if (run) {
      run.stopped = true;
      run.clockStoppedAtMs ??= this.now();
    }
  }

  /**
   * Let a queued user message in at the next provider-turn boundary. External
   * runtimes cannot splice input into a running turn, and every continuation
   * round lives inside one submission, so without this a typed message waited
   * for the whole Goal run. The Goal stays active; the user's message starts
   * the next run of it.
   */
  yieldAfterTurn(sessionId: string): boolean {
    const run = this.runs.get(sessionId);
    if (!run || !this.isCurrent(run)) return false;
    run.yieldRequested = true;
    return true;
  }

  /**
   * The provider-facing half of a yield. One provider turn can run for many
   * minutes, so waiting for its boundary alone still starved the user's
   * message: the running turn is asked to wrap up, once per run. Returns the
   * notice to deliver, or undefined when none is due.
   */
  takeYieldNotice(run: ExternalGoalRun): string | undefined {
    if (!run.yieldRequested || run.yieldNoticeSent || !this.isCurrent(run)) return undefined;
    run.yieldNoticeSent = true;
    return EXTERNAL_GOAL_YIELD_NOTICE;
  }

  /** Ask the running provider turn to wrap up. If it cannot be steered, the next turn carries the notice. */
  steerYieldNotice(
    sessionId: string,
    session: { steer?: (text: string) => Promise<unknown> },
  ): void {
    const run = this.running(sessionId);
    if (!run || !session.steer) return;
    const notice = this.takeYieldNotice(run);
    if (!notice) return;
    void session.steer(notice).catch((error) => {
      if (this.running(sessionId) === run) run.yieldNoticeSent = false;
      dlog("external-runtime", "goal.yield_notice_failed", { sessionId, error: String(error) });
    });
  }

  /**
   * The model needs the user's answer for part of its work (an approval, a
   * choice, missing information). Asking does not stop the Goal: the question
   * is shown and persisted, and the Goal keeps running on work that does not
   * depend on the answer, every later instruction repeating the question.
   * The Goal parks on it only when nothing else is left: the model re-asks the
   * same question, or turns in a row run no work tool (`userQuestionTurnEnd`).
   */
  waitForUser(sessionId: string, args: Record<string, unknown>) {
    const run = this.runs.get(sessionId);
    if (
      !run ||
      !this.isCurrent(run) ||
      args.goalId !== run.goal.goalId ||
      args.revision !== run.goal.revision
    ) {
      return {
        ok: false,
        message: "Goal changed or is not running; read get_goal before retrying.",
      };
    }
    if (run.askedThisTurn) {
      return {
        ok: false,
        message:
          "You already called wait_for_user in this turn; only one call is accepted. Continue with work that does not depend on the answer.",
      };
    }
    const parsed = normalizeGoalQuestion(args);
    if ("error" in parsed) return { ok: false, message: parsed.error };
    const pending = this.pending(sessionId);
    if (this.manager.goalQuestionWasClosed(sessionId, run.goal, parsed.question.text)) {
      return {
        ok: false,
        message:
          "The user already replied to or passed over this question. Do not ask it again: act on their reply, or keep the default you stated and mention it in your summary.",
      };
    }
    run.askedThisTurn = true;
    if (pending) {
      // An unanswered question stays the one on screen; a new one never replaces it.
      if (sameQuestion(pending.text) !== sameQuestion(parsed.question.text)) {
        return {
          ok: false,
          message: `Your earlier question is still open, so the new one was not shown: ${goalQuestionFullText(pending.text, pending.questions)} Continue with work that does not depend on it. If nothing else is left, call wait_for_user again with that same question; the goal then waits for the reply.`,
        };
      }
      // Asked again: nothing is left but the answer.
      run.parkForUser = true;
      return {
        ok: true,
        message:
          "The question is still shown to the user. The goal waits for their reply when this turn ends: end your turn now and do not repeat the question in your reply text.",
      };
    }
    const question = parsed.question;
    const state = this.manager.readSessionState(sessionId);
    // The question and the run that asked are persisted with the Goal, so the
    // reply banner and the owner's notice can be rebuilt after a restart.
    const asked = {
      ...(state?.runId ? { runId: state.runId } : {}),
      question: { text: question.text, detail: questionStructure(question) },
    };
    if (!state || !this.manager.setGoalQuestion(state, run.goal, asked)) {
      run.askedThisTurn = false;
      return {
        ok: false,
        message: "Could not persist the question; retry the call.",
      };
    }
    this.pendingQuestions.set(sessionId, question);
    this.questionsRestored.add(sessionId);
    run.idleTurnsWithQuestion = 0;
    this.emit(sessionId, {
      type: "goal_progress",
      goalId: run.goal.goalId,
      revision: run.goal.revision,
      status: "not_met",
      ...this.progress(run, run.turns + 1),
      ...questionFields(question, false),
    });
    return {
      ok: true,
      message:
        question.level === "consent"
          ? "CodeShell shows the question to the user; the goal keeps running. Do not perform the action you asked about until the user explicitly agrees. Continue now with work that does not depend on the answer, and do not repeat the question in your reply text. If nothing else is left, call wait_for_user again with the same question; the goal then waits for the reply."
          : "CodeShell shows the question to the user; the goal keeps running. Continue now with work that does not depend on the answer, and do not repeat the question in your reply text. If nothing else is left, call wait_for_user again with the same question; the goal then waits for the reply.",
    };
  }

  /**
   * Whether the Goal parks on its open question when this provider turn ends:
   * the model re-asked it, or this is the second turn in a row (after the
   * question) that ran no work tool. Call before `backgroundTurnEnd`, which
   * resets the turn's tool count.
   */
  userQuestionTurnEnd(run: ExternalGoalRun | undefined): "park" | "none" {
    if (!run) return "none";
    const asked = run.askedThisTurn === true;
    const requested = run.parkForUser === true;
    run.askedThisTurn = false;
    run.parkForUser = false;
    if (!this.pending(run.sessionId)) {
      run.idleTurnsWithQuestion = 0;
      return "none";
    }
    if (requested) return "park";
    // The turn that asked is not counted: its reply is where the model hands over.
    if (asked || run.turnToolCalls > 0) {
      run.idleTurnsWithQuestion = 0;
      return "none";
    }
    run.idleTurnsWithQuestion = (run.idleTurnsWithQuestion ?? 0) + 1;
    return run.idleTurnsWithQuestion >= EXTERNAL_GOAL_IDLE_TURNS_BEFORE_USER_PARK ? "park" : "none";
  }

  /**
   * What the Goal parks on when this provider turn ends, if anything. Running
   * background work wins: its completion wakes the Goal, which then still has
   * its question open beside it.
   */
  turnEndWait(
    run: ExternalGoalRun | undefined,
    backgroundRunning: boolean,
  ): "background" | "user" | undefined {
    // Read the question first: the background check resets the turn's tool count.
    const user = this.userQuestionTurnEnd(run) === "park";
    if (run?.unreadUserReply) {
      run.turnToolCalls = 0;
      run.lastTurnIdle = false;
      return undefined;
    }
    if (this.backgroundTurnEnd(run, backgroundRunning) === "park") return "background";
    return user ? "user" : undefined;
  }

  /** Park the matching live Goal on its open question until the user replies. */
  waitForUserAnswer(run: ExternalGoalRun): boolean {
    const question = this.pending(run.sessionId);
    if (!question || !this.isCurrent(run)) return false;
    const state = this.manager.readSessionState(run.sessionId);
    const persisted = state?.goalLifecycle;
    const runId =
      persisted && "runId" in persisted && typeof persisted.runId === "string"
        ? persisted.runId
        : state?.runId;
    const asked = {
      ...(runId ? { runId } : {}),
      question: { text: question.text, detail: questionStructure(question) },
    };
    if (!state || !this.manager.markGoalWaiting(state, run.goal, "user", asked)) return false;
    run.idleTurnsWithQuestion = 0;
    run.clockStoppedAtMs ??= this.now();
    this.emit(run.sessionId, {
      type: "goal_progress",
      goalId: run.goal.goalId,
      revision: run.goal.revision,
      status: "not_met",
      ...this.progress(run, run.turns),
      // The question itself travels in `waitingForUser`; never duplicate it here.
      gaps: "等待你的回复",
      ...questionFields(question, true),
    });
    return true;
  }

  /**
   * The model declares it has nothing left to do until background work
   * finishes. Only then does the Goal park at the end of this turn; without
   * the call, a turn that ends beside running work simply continues.
   */
  waitForBackground(
    sessionId: string,
    args: Record<string, unknown>,
    backgroundRunning: boolean,
    providerRunning = false,
  ) {
    const run = this.runs.get(sessionId);
    if (
      !run ||
      !this.isCurrent(run) ||
      args.goalId !== run.goal.goalId ||
      args.revision !== run.goal.revision
    ) {
      return {
        ok: false,
        message: "Goal changed or is not running; read get_goal before retrying.",
      };
    }
    if (!backgroundRunning) {
      // The current provider already owns this wait. Never transfer it to
      // the persisted Host queue: no notification can wake it after exit.
      if (providerRunning)
        return {
          ok: true,
          message:
            "The current runtime has live background work. End this response to let it deliver the result. This wait ends with the process. Do not poll.",
        };
      return {
        ok: false,
        message:
          "No background task is still running (a finished result may already be queued for you). Continue working instead of waiting.",
      };
    }
    run.awaitingBackground = true;
    return {
      ok: true,
      message:
        "The goal parks when this turn ends and resumes when a background task completes. End your turn now; do not poll.",
    };
  }

  /**
   * What a finished provider turn does about background work that is still
   * running. `park`: the model asked to wait, or it was already told the work
   * is running and then did nothing (no tool call), so the host parks for it
   * instead of re-prompting an idle model. `remind`: continue, naming the
   * running work in the next prompt.
   */
  backgroundTurnEnd(
    run: ExternalGoalRun | undefined,
    running: boolean,
  ): "park" | "remind" | "none" {
    if (!run) return "none";
    const requested = run.awaitingBackground === true;
    const idleAfterReminder = run.backgroundReminded === true && run.turnToolCalls === 0;
    run.awaitingBackground = false;
    run.backgroundReminded = false;
    run.lastTurnIdle = run.turnToolCalls === 0;
    run.turnToolCalls = 0;
    if (!running) return "none";
    if (requested || idleAfterReminder) return "park";
    run.backgroundReminded = true;
    return "remind";
  }

  /** Count the turn's own work: top-level tool calls other than Goal controls. */
  observeTurnEvent(run: ExternalGoalRun, event: StreamEvent): void {
    if (
      event.type === "tool_use_start" &&
      !("agentId" in event && event.agentId !== undefined) &&
      !isExternalGoalToolName(event.toolCall.toolName)
    )
      run.turnToolCalls++;
  }

  /** The automatic continuation prompt, naming still-running background work. */
  continuation(run: ExternalGoalRun, running?: ExternalGoalWaitingTask[]): string {
    const lines = ["继续处理尚未完成的目标。"];
    if (run.unreadUserReply) {
      lines.push(
        "The user answered the open Goal question: " + JSON.stringify(run.unreadUserReply),
      );
      run.unreadUserReply = undefined;
    }
    // Only the turn that was found beside running work carries the reminder.
    if (run.backgroundReminded) {
      const names = (running ?? []).map((task) => `"${task.label}"`).join(", ");
      lines.push(
        [
          "<background_work>",
          `Background work is still running${names ? `: ${names}` : ""}. CodeShell notifies you when it completes; do not poll, sleep or re-check it.`,
          "If there is work that does not depend on it, continue that work now. If nothing is left to do until it finishes, call mcp__codeshell_tools__wait_for_background with this goalId and revision and end your turn.",
          "</background_work>",
        ].join("\n"),
      );
    }
    // The turn before ran no work tool beside the open question: the next idle one parks.
    if ((run.idleTurnsWithQuestion ?? 0) > 0 && this.pending(run.sessionId)) {
      lines.push(
        [
          "<open_question>",
          `Your last turn did no work while your question is still unanswered: ${this.pendingQuestionForModel(run.sessionId)}`,
          "Continue now with work that does not depend on the answer. If nothing is left, call mcp__codeshell_tools__wait_for_user again with the same question and end your turn; a turn without work also makes the goal wait for the reply.",
          "</open_question>",
        ].join("\n"),
      );
    }
    lines.push(this.instruction(run));
    return lines.join("\n\n");
  }

  pendingQuestion(sessionId: string): string | undefined {
    return this.pending(sessionId)?.text;
  }

  /** The open question with its choices spelled out, as the model is reminded of it. */
  private pendingQuestionForModel(sessionId: string): string {
    const pending = this.pending(sessionId)!;
    return goalQuestionFullText(pending.text, pending.questions);
  }

  /**
   * The Goal is parked on the user's answer: automatic work must not drive it.
   * An open question alone (the Goal still running beside it) is not a wait.
   */
  isWaitingForUser(sessionId: string): boolean {
    const lifecycle = this.manager.readSessionState(sessionId)?.goalLifecycle;
    return lifecycle?.phase === "waiting" && lifecycle.waitKind === "user";
  }

  /** Question fields for a marker of this Session: open, or parked on. */
  private markerQuestion(sessionId: string) {
    return questionFields(this.pending(sessionId), this.isWaitingForUser(sessionId));
  }

  /** A real user message (not an automatic continuation) answers the open question. */
  userReplied(sessionId: string, expectedKey?: string, replyRunId?: string): boolean {
    const answered = this.pending(sessionId);
    if (!answered) return false;
    // The persisted copy goes with it: a wait that outlives this message
    // (the Goal is not driven by it) must not show the question again later.
    const state = this.manager.readSessionState(sessionId);
    const goal = this.read(sessionId);
    if (
      !state ||
      !goal ||
      (expectedKey !== undefined && expectedKey !== goalReplyKey(goal, answered.text)) ||
      !this.manager.setGoalQuestion(state, goal, {}, answered.text, replyRunId)
    )
      return false;
    this.pendingQuestions.delete(sessionId);
    return true;
  }

  private forgetQuestions(sessionId: string): void {
    this.pendingQuestions.delete(sessionId);
    this.questionsRestored.add(sessionId);
  }

  end(run: ExternalGoalRun): void {
    if (this.runs.get(run.sessionId) === run) this.runs.delete(run.sessionId);
    // Accounting for this run belongs to the goal identity even if it was
    // edited, paused or completed meanwhile; a replaced goal drops it.
    const state = this.manager.readSessionState(run.sessionId);
    if (state && run.goal.goalId) {
      this.manager.recordGoalProgress(state, run.goal.goalId, {
        rounds: run.turns,
        activeMs: this.elapsed(run),
      });
    }
  }

  /**
   * `pauseReason` is recorded with a pause and is the host's to state: a
   * control from a client is the user's own pause. `pauseRunId` names the run
   * a pause ended (a limit pause is always inside one).
   */
  update(
    sessionId: string,
    patch: ExternalGoalUpdate,
    pauseReason: PersistedPauseReason = "user",
    pauseRunId?: string,
  ) {
    if (!patch.expectedGoalId || !positiveInteger(patch.expectedRevision)) {
      throw new Error("Goal controls require the current goalId and revision");
    }
    if (patch.objective !== undefined) normalizeExternalGoalInput(patch.objective);
    if (patch.paused !== undefined && typeof patch.paused !== "boolean") {
      throw new Error("Invalid goal pause state");
    }
    if (patch.objective === undefined && patch.paused === undefined) {
      throw new Error("A goal update is required");
    }
    // Resume of a Goal whose run is already going: a second click (or a
    // toggle the user repeats because nothing seemed to happen) must not
    // abort that run and start another under a new revision.
    const live = this.runs.get(sessionId);
    if (
      patch.paused === false &&
      patch.objective === undefined &&
      live &&
      this.isCurrent(live) &&
      live.goal.goalId === patch.expectedGoalId
    )
      return { ...this.get(sessionId), updated: false };
    const lostWait = isGoalWaitAbandoned(this.manager.readSessionState(sessionId)?.goalLifecycle);
    const updated = this.manager.updateActiveGoal(sessionId, {
      ...patch,
      ...(patch.paused === true ? { pauseReason, ...(pauseRunId ? { pauseRunId } : {}) } : {}),
    });
    if (!updated) return { ...this.get(sessionId), updated: false };
    if (lostWait && !updated.goal.paused) this.lostWaits.add(sessionId);
    else this.lostWaits.delete(sessionId);
    this.stop(sessionId);
    this.emitUpdated(sessionId, updated.goal);
    return { ...this.get(sessionId), updated: true };
  }

  delete(sessionId: string, expected?: { expectedGoalId?: string; expectedRevision?: number }) {
    if (
      expected &&
      (expected.expectedGoalId !== undefined || expected.expectedRevision !== undefined) &&
      (!expected.expectedGoalId || !positiveInteger(expected.expectedRevision))
    ) {
      throw new Error("Goal deletion requires the current goalId and revision");
    }
    const goal = this.read(sessionId);
    const cleared = this.manager.clearActiveGoal(sessionId, {
      goalId: expected?.expectedGoalId ?? goal?.goalId,
      revision: expected?.expectedRevision ?? goal?.revision,
    });
    if (cleared) {
      this.stop(sessionId);
      this.forgetQuestions(sessionId);
      this.emit(sessionId, {
        type: "goal_cleared",
        goalId: goal?.goalId,
        revision: goal?.revision,
      });
    }
    return { ok: true as const, cleared };
  }

  extend(sessionId: string, extension: ExternalGoalExtension) {
    const keys = ["addTurns", "addTokenBudget", "addTimeBudgetMs", "addStopBlocks"] as const;
    if (!keys.some((key) => extension[key] !== undefined)) {
      throw new Error("At least one goal extension is required");
    }
    for (const key of keys) {
      if (extension[key] !== undefined && !positiveInteger(extension[key])) {
        throw new Error(`Invalid goal extension ${key}`);
      }
    }
    const run = this.runs.get(sessionId);
    if (!run || !this.isCurrent(run)) throw new Error("No active external goal run to extend");
    const { operationId } = extension;
    if (operationId !== undefined) {
      const taken = (run.extensions ??= new Set());
      if (taken.has(operationId)) extension = {};
      taken.add(operationId);
    }
    const add = (current: number, delta = 0) => Math.min(Number.MAX_SAFE_INTEGER, current + delta);
    // A limit the Goal never had stays absent: there is nothing to extend.
    if (run.maxTurns !== undefined) run.maxTurns = add(run.maxTurns, extension.addTurns);
    run.maxStopBlocks = add(run.maxStopBlocks, extension.addStopBlocks);
    if (extension.addTokenBudget) {
      run.tokenBudget = add(run.tokenBudget ?? run.tokensUsed, extension.addTokenBudget);
    }
    if (run.timeBudgetMs !== undefined)
      run.timeBudgetMs = add(run.timeBudgetMs, extension.addTimeBudgetMs);
    return {
      ok: true as const,
      limits: {
        ...(run.maxTurns !== undefined ? { maxTurns: run.maxTurns } : {}),
        maxStopBlocks: run.maxStopBlocks,
        ...(run.tokenBudget !== undefined ? { tokenBudget: run.tokenBudget } : {}),
        ...(run.timeBudgetMs !== undefined ? { timeBudgetMs: run.timeBudgetMs } : {}),
      },
    };
  }

  /** Time left of the Goal's own budget; infinite when it set none. */
  remainingTime(run: ExternalGoalRun): number {
    if (run.timeBudgetMs === undefined) return Number.POSITIVE_INFINITY;
    return Math.max(0, run.timeBudgetMs - (this.now() - run.startedAtMs));
  }

  /**
   * The Session's background work was dropped with its runtime, so the wait on
   * it is over: settle the clock now. The Goal stays unpaused, and opening the
   * Session continues it.
   */
  releaseWait(sessionId: string): void {
    try {
      const state = this.manager.readSessionState(sessionId);
      if (state?.goalLifecycle?.phase === "waiting")
        this.manager.recordGoalProgress(state, state.goalLifecycle.goalId, {}, releaseGoalDriver);
    } catch (error) {
      dlog("external-runtime", "goal.release_wait_failed", { sessionId, error: String(error) });
    }
  }

  /** The turn that continues a resumed Goal, told once that the work it waited on is gone. */
  resumeTask(sessionId: string): string {
    const lost = this.lostWaits.delete(sessionId);
    return lost
      ? "继续执行已保存的目标。你之前等待的后台任务已随上次退出中断，不会再返回结果；先核对它实际完成到哪里，再继续。"
      : "继续执行已保存的目标。";
  }

  /** Park only the matching live Goal; completion delivery will re-arm it. */
  waitForBackgroundWork(run: ExternalGoalRun, tasks: ExternalGoalWaitingTask[] = []): boolean {
    if (!this.isCurrent(run)) return false;
    const state = this.manager.readSessionState(run.sessionId);
    if (!state || !this.manager.markGoalWaiting(state, run.goal, "background")) return false;
    // The persisted lifecycle owns time from waitingSinceMs onward. Avoid
    // charging the same interval again if the run's cleanup is delayed.
    run.clockStoppedAtMs ??= Math.min(
      this.now(),
      state.goalLifecycle?.phase === "waiting" ? state.goalLifecycle.waitingSinceMs : this.now(),
    );
    this.emit(run.sessionId, {
      type: "goal_progress",
      goalId: run.goal.goalId,
      revision: run.goal.revision,
      status: "not_met",
      ...this.progress(run, run.turns),
      waiting: {
        kind: "background_work",
        sinceMs: this.now(),
        ...(tasks.length > 0 ? { tasks } : {}),
      },
      ...this.markerQuestion(run.sessionId),
    });
    return true;
  }

  afterTurn(
    run: ExternalGoalRun,
    tokens: number,
    output: string,
    waitingForBackgroundWork = false,
    waitingForUser = false,
  ): boolean {
    run.turns++;
    if (Number.isFinite(tokens) && tokens > 0) run.tokensUsed += tokens;
    // No progress: the same reply again, or a turn that ran no tool. A turn
    // that parks (on background work or the user's answer) is a wait, not a
    // turn without progress.
    const parks = waitingForBackgroundWork || waitingForUser;
    const idle = run.lastTurnIdle === true && !parks;
    run.lastTurnIdle = undefined;
    run.stopBlocks = parks ? 0 : run.lastOutput === output || idle ? run.stopBlocks + 1 : 0;
    run.lastOutput = output;
    if (!this.isCurrent(run) || run.yieldRequested) return false;
    const limit: ExternalGoalPauseReason | undefined =
      run.tokenBudget !== undefined && run.tokensUsed >= run.tokenBudget
        ? "token_budget"
        : this.remainingTime(run) === 0
          ? "time_budget"
          : run.maxTurns !== undefined && run.turns >= run.maxTurns
            ? "turn_limit"
            : run.stopBlocks >= run.maxStopBlocks
              ? "no_progress"
              : undefined;
    if (limit) {
      this.pause(run, limit);
      return false;
    }
    if (parks) return true;
    const remaining = run.maxTurns !== undefined ? run.maxTurns - run.turns : Infinity;
    this.emit(run.sessionId, {
      type: "goal_progress",
      goalId: run.goal.goalId,
      revision: run.goal.revision,
      status: remaining <= 2 ? "approaching_limit" : "not_met",
      ...this.progress(run, run.turns),
      gaps: "外部运行器尚未声明目标完成，继续处理。",
      ...(remaining <= 2 ? { turnsRemaining: remaining, nearest: "turns" as const } : {}),
      ...this.markerQuestion(run.sessionId),
    });
    return true;
  }

  /**
   * Pause the Goal. A budget or limit pause ends the run as `limit_stop`
   * (Mimi notices read it as blocked on a limit); a pause the user asked for
   * (`byUser`, a Stop) does not.
   */
  pause(run: ExternalGoalRun, reason: ExternalGoalPauseReason, byUser = false): void {
    if (!this.isCurrent(run)) return;
    const result = this.update(
      run.sessionId,
      {
        paused: true,
        expectedGoalId: run.goal.goalId!,
        expectedRevision: run.goal.revision!,
      },
      reason,
      // The run in flight (the recorder persisted its id when it began): the
      // paused record names it, so the pause's notice is the same after a restart.
      this.manager.readSessionState(run.sessionId)?.runId,
    );
    if (result.updated) {
      if (!byUser) run.limited = true;
      this.emit(run.sessionId, {
        type: "goal_progress",
        goalId: result.goalId,
        revision: result.revision,
        status: "not_met",
        ...this.progress(run, run.turns),
        gaps: `${PAUSE_TEXT[reason]}；目标已暂停，可继续。`,
        pauseReason: reason,
        ...this.markerQuestion(run.sessionId),
      });
    }
  }

  settle(
    sessionId: string,
    status: "completed" | "cancelled",
    args: Record<string, unknown>,
    pausedGoal?: GoalConfig,
  ) {
    const live = this.runs.get(sessionId);
    const run = !pausedGoal && live && this.isCurrent(live) ? live : undefined;
    const goal = pausedGoal ? this.read(sessionId) : run?.goal;
    if (
      !goal ||
      (pausedGoal && (!goal.paused || !sameVersion(goal, pausedGoal))) ||
      args.goalId !== goal.goalId ||
      args.revision !== goal.revision
    ) {
      return {
        ok: false,
        message: "Goal changed or is not running; read get_goal before retrying.",
      };
    }
    if (
      status === "cancelled" &&
      (args.confirm !== true || typeof args.reason !== "string" || !args.reason.trim())
    ) {
      return { ok: false, message: "Cancellation requires confirm=true and the user's reason." };
    }
    const state = this.manager.readSessionState(sessionId);
    const pausedProgress = pausedGoal ? this.manager.readGoalProgress(sessionId) : undefined;
    if (!state || this.manager.saveGoalTerminalOutcome(state, goal, status) !== "persisted") {
      return { ok: false, message: "Goal changed or could not be saved; no completion recorded." };
    }
    if (run) {
      run.stopped = true;
      run.settled = status;
      run.clockStoppedAtMs ??= this.now();
    }
    this.forgetQuestions(sessionId);
    if (status === "completed") {
      this.emit(sessionId, {
        type: "goal_progress",
        goalId: goal.goalId,
        revision: goal.revision,
        status: "met",
        ...(run
          ? this.progress(run, run.turns + 1)
          : {
              round: pausedProgress?.rounds ?? 0,
              ...(pausedProgress && {
                progress: {
                  rounds: pausedProgress.rounds,
                  activeMs: pausedProgress.activeMs,
                  atMs: this.now(),
                },
              }),
            }),
        ...(typeof args.summary === "string" ? { gaps: args.summary } : {}),
      });
    } else {
      this.emit(sessionId, {
        type: "goal_cleared",
        goalId: goal.goalId,
        revision: goal.revision,
      });
    }
    return { ok: true, status };
  }

  pausedInstruction(goal: GoalConfig): string {
    return [
      "<codeshell_paused_goal>",
      `Paused goal: ${goal.objective}`,
      `goalId: ${goal.goalId}; revision: ${goal.revision}.`,
      "Handle the user's message as an ordinary turn. The Goal remains paused.",
      "If the user explicitly confirms the Goal is complete or accepts the finished result, call mcp__codeshell_tools__complete_goal with the current goalId and revision.",
      "Only if the user explicitly requests cancellation, call mcp__codeshell_tools__cancel_goal with the current goalId and revision, confirm=true, and the user's reason.",
      "</codeshell_paused_goal>",
    ].join("\n");
  }

  /** The budgets this Goal's configuration set, for the instruction; empty when it set none. */
  private budgetNote(run: ExternalGoalRun): string {
    const budgets = [
      ...(run.maxTurns !== undefined ? [`${run.maxTurns} provider turns`] : []),
      ...(run.timeBudgetMs !== undefined ? [`${run.timeBudgetMs} ms`] : []),
      ...(run.tokenBudget !== undefined ? [`${run.tokenBudget} tokens`] : []),
    ];
    return budgets.length > 0 ? ` (this run: ${budgets.join(", ")})` : "";
  }

  /**
   * The clock, stated in every instruction: the model is the one that decides
   * when a Goal with a duration or a deadline is done, and it has no other
   * reliable source for how long the Goal has been driven.
   */
  private clockNote(run: ExternalGoalRun): string {
    const { rounds, activeMs, atMs } = this.progress(run, run.turns).progress;
    const minutes = Math.floor(activeMs / 60_000);
    const spent = `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
    const setAt = run.goal.setAtMs
      ? `The goal was set at ${new Date(run.goal.setAtMs).toISOString()}; it`
      : "It";
    return `Time: ${setAt} is now ${new Date(atMs).toISOString()}. CodeShell has driven this goal for ${spent} over ${rounds} ${rounds === 1 ? "turn" : "turns"} so far; time while it was paused or parked on a question to the user is not counted. get_goal returns these figures as of the moment you call it. When the objective names a duration or a deadline, judge it against these figures, not against your own estimate.`;
  }

  instruction(run: ExternalGoalRun): string {
    return [
      "<codeshell_goal>",
      `Goal: ${run.goal.objective}`,
      `goalId: ${run.goal.goalId}; revision: ${run.goal.revision}; setAtMs: ${run.goal.setAtMs}.`,
      this.clockNote(run),
      "Continue useful work toward this persisted goal. A normal final reply does not complete it.",
      "Only when the objective is fully achieved, call mcp__codeshell_tools__complete_goal with this goalId and revision and a completion summary.",
      "Only if the user explicitly cancels it, call mcp__codeshell_tools__cancel_goal with this goalId, revision, confirm=true and the user's reason.",
      "Use mcp__codeshell_tools__get_goal to check the current identity. Do not call the runtime's separate create_goal/update_goal tools for this CodeShell goal.",
      `CodeShell does not stop this goal on a timer or after a number of turns. It stops driving it only when the user pauses it, when ${run.maxStopBlocks} turns in a row make no progress (the same reply again, or a turn that runs no tool), or when a budget the user set for it runs out${this.budgetNote(run)}. If it stops, do not claim completion.`,
      "CodeShell sends automatic continuation messages (such as 继续处理尚未完成的目标 or 继续执行已保存的目标) to keep this goal moving. Such a message is not a reply from the user: it never answers a question you asked and never grants an approval you requested.",
      "Decisions come in three levels. L0, a reversible engineering or quality decision (how to split a change, which step first, naming): decide it yourself and do not ask. L1, a preference with a sensible default (for example which kind of release was meant): state the default you are taking, proceed with it, and list it in your final summary so the user can change it. L2, an outward-facing or irreversible step the objective asks for (signing up for a service, authorizing an app, sending, publishing): the objective and what the user said in this conversation are the authorization. Do it, and list it in your final summary. Which tool calls need approval is decided by this session's permission settings and the runtime's own approval prompts; do not add a confirmation of your own on top of them.",
      'Ask with level "consent" only for an irreversible step that neither the objective nor the user has authorized, such as spending money, deleting data that cannot be restored, or an action outside what the objective describes. When the user has allowed a kind of action (for example 都同意, 全部允许, 不要再问), that covers every action of that kind for this goal: never ask about it again. A reply that tells you to go on (同意, 继续, 好, 行) answers an open consent question with yes.',
      'When only the user can remove a blocker (a captcha, a code sent to their phone, a login only they can complete, a credential you do not have), finish everything else you can first, then ask once with level "preference" and say exactly what you need.',
      'To ask, call mcp__codeshell_tools__wait_for_user with this goalId and revision and a level ("preference" or "consent"). When the answer is a choice between known options, pass them as `questions` (1-3 short questions, each with 2-4 options, the recommended one first; add `default` only when you would take another one); the user picks them in a banner. Never write a multiple-choice question as text. Keep `question` to one or two sentences (it is optional when `questions` is given) and put longer background in your reply. A consent call is a single yes/no question. CodeShell shows the question to the user and the goal keeps running: do not repeat the question in your reply text, and continue with work that does not depend on the answer (for consent, never perform the asked action before the user agrees). Only when nothing else is left, call wait_for_user again with the same question and end your turn; the goal then waits for the reply. Only one wait_for_user call is accepted per turn, and only one question is open at a time, so put every open decision into that one call.',
      "Ask sparingly: every question interrupts the user. Never ask again a question the user has already answered, skipped or left unanswered, and never ask about an action the user has already allowed: act on their answer, or keep the default you stated and mention it in your summary.",
      "When background work you started is still running, CodeShell tells you when it completes; do not poll or sleep. Keep doing work that does not depend on it. Only when nothing is left to do until it finishes, call mcp__codeshell_tools__wait_for_background with this goalId and revision and end your turn; the goal then parks and resumes on completion.",
      "Never present the current state of a live, remote or production system (what is deployed, what a server or database contains, what is published) as fact unless you checked it in this session. Otherwise label the claim explicitly as inferred from documentation and unverified, and verify before planning irreversible steps on it.",
      "When the objective is a matter of judgment (looks good enough, no obvious differences, acceptable quality), the user's verdict decides it. If the user says the current result is acceptable or good enough (for example 可以接受, 还好, 行, 就这样), take that as acceptance of the result as a whole, not only of the part you showed, unless they explicitly limit it. Then finish wrap-up work such as committing and recording known limitations, and call mcp__codeshell_tools__complete_goal; do not ask the user to accept the remaining items one by one.",
      ...(run.turns === 0 && this.lastUserReply(run.sessionId)
        ? [
            "This Goal has a prior user reply. When resuming work that depends on it, read get_goal for the exact question and answer.",
          ]
        : []),
      ...(this.pending(run.sessionId)
        ? [
            `The user has not yet answered your question: ${this.pendingQuestionForModel(run.sessionId)} It is still shown to them. Continue with work that does not depend on that answer, and do not perform anything that does (for consent, the asked action). If nothing else is left, call wait_for_user again with the same question and end your turn; the goal then waits for the reply.`,
          ]
        : []),
      "</codeshell_goal>",
    ].join("\n");
  }

  /**
   * Goal-level round and time for a marker. `turnsCounted` is the provider
   * turns of this run that the marker covers (the in-flight turn included when
   * it is emitted from inside that turn).
   */
  private progress(run: ExternalGoalRun, turnsCounted: number) {
    const atMs = this.now();
    const rounds = run.progressBase.rounds + turnsCounted;
    return {
      round: rounds,
      progress: {
        rounds,
        activeMs: run.progressBase.activeMs + this.elapsed(run, atMs),
        atMs,
      },
    };
  }

  private elapsed(run: ExternalGoalRun, atMs = this.now()): number {
    return Math.max(0, (run.clockStoppedAtMs ?? atMs) - run.startedAtMs);
  }

  private emitUpdated(sessionId: string, goal: GoalConfig): void {
    this.emit(sessionId, {
      type: "goal_updated",
      goalId: goal.goalId,
      revision: goal.revision,
      objective: goal.objective,
      paused: goal.paused === true,
      ...(goal.setAtMs ? { setAtMs: goal.setAtMs } : {}),
    });
  }
}
