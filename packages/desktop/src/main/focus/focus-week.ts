import {
  focusLine,
  focusShiftDay,
  type FocusChannel,
  type FocusExternalFailure,
  type FocusLogCall,
  type FocusLogResult,
} from "../../shared/focus-log.js";
import {
  focusWeekStart,
  type FocusWeekChoice,
  type FocusWeekFailure,
  type FocusWeekResult,
  type FocusWeekStatus,
} from "../../shared/focus-week.js";
import { ExternalReplyError } from "../pet/pet-external-reply-model.js";
import type { ReplyModel } from "../pet/pet-notice-reply-interpreter.js";
import { askModels, ModelTimeoutError, SameModelSkipped } from "../pet/pet-proactive-models.js";
import { ORGANIZE_TIMEOUT_MS } from "./focus-organize.js";
import {
  buildWeekQuestion,
  layoutWeek,
  parseWeekAnswer,
  WEEK_SYSTEM_PROMPT,
  type WeekAnswer,
} from "./focus-week-prompt.js";

export interface FocusWeekDeps {
  /** The log on the Host's storage thread. */
  log<C extends FocusLogCall>(call: C): Promise<FocusLogResult<C>>;
  /**
   * The model source organizing uses, the same function: one provider
   * snapshot per question, and an external model is never mixed with an API one.
   */
  models(): {
    channel: FocusChannel | "none" | "unavailable" | "settings-unreadable";
    models: readonly ReplyModel[];
  };
  /** A report started or ended; windows read again. */
  changed(): void;
  /** For the log: counts and how it ended, never a title or a record's text. */
  trace?(event: FocusWeekEvent): void;
  now?: () => number;
  timeoutMs?: number;
}

export type FocusWeekEvent = FocusWeekResult & {
  /** Sections asked about; 0 when no model was asked. */
  focuses: number;
  /** Answers that came back, usable or not. */
  answers: number;
  /** How long each unusable answer was, in characters. */
  rejected: number[];
};

/** `by`: which kind of model failed, when one was asked; `external`: its question's own reason. */
type Failure = {
  code: FocusWeekFailure;
  detail?: string;
  by?: FocusChannel;
  external?: FocusExternalFailure;
};

function reason(error: unknown): string | undefined {
  return focusLine(error instanceof Error ? error.message : String(error ?? ""), 300) || undefined;
}

/**
 * Week reports, one at a time in this process: read the week's day reports
 * and records, ask one question, store the laid-out Markdown as a `week`
 * line. A week without records asks nothing; a failure stores nothing.
 */
export function createFocusWeekly(deps: FocusWeekDeps) {
  const now = deps.now ?? Date.now;
  let status: FocusWeekStatus = { state: "idle" };
  let running: Promise<FocusWeekResult> | undefined;

  const changed = () => {
    try {
      deps.changed();
    } catch {
      // A window that cannot be told does not stop the report.
    }
  };

  async function generate(week: string, tally: Omit<FocusWeekEvent, keyof FocusWeekResult>) {
    const ended = (result: Failure | { status: "done" | "empty" }): FocusWeekResult =>
      "code" in result
        ? {
            status: "failed",
            at: now(),
            week,
            code: result.code,
            ...(result.detail ? { detail: result.detail } : {}),
            ...(result.by ? { by: result.by } : {}),
            ...(result.external ? { external: result.external } : {}),
          }
        : { status: result.status, at: now(), week };
    try {
      // The seven days before the next Monday; the week has at most seven.
      const [days, overview] = await Promise.all([
        deps.log({
          type: "read",
          query: { view: "days", before: focusShiftDay(week, 7), limit: 7 },
        }),
        deps.log({ type: "read", query: { view: "overview" } }),
      ]);
      const question = buildWeekQuestion(week, days.days, overview.items);
      if (!question) return ended({ status: "empty" });
      tally.focuses = question.focuses.size;
      let source: ReturnType<FocusWeekDeps["models"]>;
      try {
        source = deps.models();
      } catch (error) {
        // The models could not be put together; nothing was asked.
        return ended({ code: "provider", detail: reason(error) });
      }
      const { channel, models } = source;
      if (channel === "settings-unreadable") return ended({ code: channel });
      if (channel === "none") return ended({ code: "no-model" });
      // The model chosen for Focus no longer resolves: nothing is asked in its place.
      if (channel === "unavailable") return ended({ code: "model-unavailable" });
      let failure: unknown;
      const answer = await askModels<WeekAnswer>({
        models,
        systemPrompt: WEEK_SYSTEM_PROMPT,
        user: question.user,
        parse: (raw) => {
          tally.answers += 1;
          const parsed = parseWeekAnswer(raw, question);
          if (!parsed) tally.rejected.push(raw.length);
          return parsed;
        },
        timeoutMs: deps.timeoutMs ?? ORGANIZE_TIMEOUT_MS,
        onError: (error) => {
          // A fallback skipped as the same model says nothing about why that model failed.
          if (!(error instanceof SameModelSkipped)) failure = error;
        },
      });
      // Told apart the way organizing tells them apart.
      if (!answer) {
        if (tally.answers) return ended({ code: "invalid-answer", by: channel });
        if (failure instanceof ModelTimeoutError) return ended({ code: "timeout", by: channel });
        // An external question's own reason, so a window can say it in its language; never read from its words.
        const external = failure instanceof ExternalReplyError ? failure.code : undefined;
        return ended({
          code: "provider",
          by: channel,
          detail: reason(failure),
          ...(external ? { external } : {}),
        });
      }
      await deps.log({ type: "week", week: { week, text: layoutWeek(answer), by: channel } });
      return ended({ status: "done" });
    } catch (error) {
      // The log could not be read or written; the next try starts over.
      return ended({ code: "storage", detail: reason(error) });
    }
  }

  return {
    /** A report in progress is joined, never repeated, whichever week was asked for. */
    start(choice: FocusWeekChoice): Promise<FocusWeekResult> {
      if (running) return running;
      const startedAt = now();
      const week = focusWeekStart(startedAt, choice);
      status = { state: "running", week, startedAt, ...(status.last ? { last: status.last } : {}) };
      changed();
      const tally = { focuses: 0, answers: 0, rejected: [] as number[] };
      running = generate(week, tally)
        .then((last) => {
          status = { state: "idle", last };
          try {
            deps.trace?.({ ...last, ...tally });
          } catch {
            // The report's own result is what matters.
          }
          return last;
        })
        .finally(() => {
          running = undefined;
          changed();
        });
      return running;
    },
    status: (): FocusWeekStatus => status,
  };
}

export type FocusWeekly = ReturnType<typeof createFocusWeekly>;
