export type GoalStreamEvent =
  // Goal mode visibility: emitted each time the goal judge re-prompts the
  // model ("not_met", carries the judge's `gaps` + the running round count),
  // when the goal is finally judged complete ("met", round = total rounds),
  // and when the continuation cap / run budget forces a stop ("exhausted").
  // The UI renders one marker bar per event so the user can count rounds.
  // No extra LLM call — `gaps` reuses the verdict the judge already produced.
  | {
      type: "goal_progress";
      /** Concrete goal instance; absent only on legacy replayed events. */
      goalId?: string;
      /** Edit/pause/resume revision for stale-event fencing. */
      revision?: number;
      status: "not_met" | "met" | "exhausted" | "approaching_limit";
      round: number;
      gaps?: string;
      /** For "approaching_limit": turns left before the maxTurns cap (TODO 3.1). */
      turnsRemaining?: number;
      /** For "approaching_limit": consecutive blocks left before maxStopBlocks (TODO 3.1). */
      stopBlocksRemaining?: number;
      /** For "approaching_limit": which ceiling is closest — drives UI copy + extend default. */
      nearest?: "turns" | "stopBlocks";
      /** The Goal stopped to wait for the user's answer to this question (wait_for_user). */
      waitingForUser?: string;
      /**
       * Structure of that question: whether it needs the user's explicit
       * consent, and for a choice 1-3 short questions with mutually exclusive
       * options (recommended first; `default` names another one the agent
       * would take). `waitingForUser` stays the plain-text form, so clients
       * that ignore this field still show the question.
       */
      waitingForUserDetail?: {
        level: "preference" | "consent";
        questions?: Array<{
          id: string;
          header?: string;
          question: string;
          options: Array<{ label: string; description?: string }>;
          default?: string;
        }>;
      };
      /**
       * A question shown to the user while the Goal keeps running (an external
       * runtime's non-blocking wait_for_user). Unlike `waitingForUser` it does
       * not stop the Goal or its clock; a marker that parks on it carries
       * `waitingForUser` instead. Repeated on every marker while unanswered.
       */
      openQuestion?: string;
      /** Structure of `openQuestion`, shaped like `waitingForUserDetail`. */
      openQuestionDetail?: {
        level: "preference" | "consent";
        questions?: Array<{
          id: string;
          header?: string;
          question: string;
          options: Array<{ label: string; description?: string }>;
          default?: string;
        }>;
      };
      /**
       * The Goal paused with this marker, and why: one of its limits ran out,
       * or the user stopped it. `gaps` restates it for people; code that
       * branches on the cause (notices, clients) reads this field.
       */
      pauseReason?: "time_budget" | "token_budget" | "turn_limit" | "no_progress" | "user_stop";
      /**
       * The Goal parked on finite background work instead of being judged
       * unmet: the run ends and the work's completion wakes it. `tasks` are
       * display-only, already-sanitized labels (untrusted text).
       */
      waiting?: {
        kind: "background_work";
        sinceMs: number;
        tasks?: Array<{ kind: string; label: string; id?: string }>;
      };
      /**
       * Goal-level accounting as of `atMs`: `rounds` (= `round`) counts judged
       * attempts across every run of this goal; `activeMs` is running plus
       * background-wait time, excluding paused/user-wait time.
       */
      progress?: { rounds: number; activeMs: number; atMs: number };
      agentId?: string;
    }
  // Persistent goal lifecycle (CC /goal style). `goal_set` fires when a send
  // establishes or REPLACES the session's active goal (`replaced` true on
  // replace). `goal_cleared` fires on explicit clear (agent/goalClear) — the
  // judge-met path emits goal_progress(met) instead. The UI keeps an
  // "active goal" per session from these + goal_progress.
  | {
      type: "goal_set";
      goalId?: string;
      revision?: number;
      objective: string;
      replaced: boolean;
      paused?: boolean;
      /** When the objective was set (epoch ms); drives the elapsed-time display. */
      setAtMs?: number;
    }
  | {
      type: "goal_updated";
      goalId?: string;
      revision?: number;
      objective: string;
      paused: boolean;
      setAtMs?: number;
    }
  | { type: "goal_cleared"; goalId?: string; revision?: number };
