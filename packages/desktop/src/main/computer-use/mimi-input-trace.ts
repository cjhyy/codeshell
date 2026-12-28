/**
 * Evidence for a character that is drawn but no longer takes the pointer.
 *
 * On 2026-12-25 the moving window kept painting while none of the input the
 * main process sent reached its page, and nothing had been logged. This keeps
 * what happened to the window in memory and writes it out when the page stops
 * answering. It only observes: it never changes the window or replays input,
 * and it records no pointer positions.
 */

/** Longest history written with a loss. */
const HISTORY = 60;
/** A pause this long starts a new run of moves. */
const PAUSE_MS = 1_000;
/** The page reports at most every 500 ms, so this span is several missed reports. */
const LOST_AFTER_MS = 2_000;
const LOST_AFTER_MOVES = 10;

export interface MimiInputTraceOptions {
  log(event: string, data?: Record<string, unknown>): void;
  now?(): number;
  /** Window state worth having next to a loss. */
  snapshot(): Record<string, unknown>;
  /** Called once per loss, after it was logged. `heardBefore`: this page took input earlier. */
  onLost?(heardBefore: boolean): void;
}

export function createMimiInputTrace(options: MimiInputTraceOptions) {
  const now = options.now ?? (() => Date.now());
  const recent: Array<{ at: number; event: string; data?: Record<string, unknown> }> = [];
  let run: { since: number; last: number; moves: number } | undefined;
  let lastReceipt: number | undefined;
  let lostAt: number | undefined;

  /** Remember only; written out with the next loss. */
  function note(event: string, data?: Record<string, unknown>): void {
    recent.push({ at: now(), event, ...(data ? { data } : {}) });
    if (recent.length > HISTORY) recent.shift();
  }

  return {
    note,
    /** Rare enough to log as it happens as well. */
    event(event: string, data?: Record<string, unknown>): void {
      note(event, data);
      options.log(`mimi_companion_${event}`, data);
    },
    /** The main process handed the page an input event. */
    sent(type: string): void {
      if (type === "mouseDown") note("mouse_down_sent");
      if (type !== "mouseMove" || lostAt !== undefined) return;
      const at = now();
      if (!run || at - run.last > PAUSE_MS) run = { since: at, last: at, moves: 0 };
      run.last = at;
      run.moves++;
      if (run.moves < LOST_AFTER_MOVES || at - run.since < LOST_AFTER_MS) return;
      lostAt = at;
      options.log("mimi_companion_input_lost", {
        unansweredMoves: run.moves,
        unansweredMs: at - run.since,
        sinceLastReceiptMs: lastReceipt === undefined ? null : at - lastReceipt,
        ...options.snapshot(),
        recent: recent.map(({ at: then, ...entry }) => ({ agoMs: at - then, ...entry })),
      });
      options.onLost?.(lastReceipt !== undefined);
    },
    /** The page confirmed that it receives pointer input. */
    received(): void {
      const at = now();
      if (lostAt !== undefined)
        options.log("mimi_companion_input_restored", { lostForMs: at - lostAt });
      lostAt = undefined;
      run = undefined;
      lastReceipt = at;
    },
    /** Input sent to the current page is still unanswered. */
    lost: (): boolean => lostAt !== undefined,
    /** A new window or page: earlier history stays, its delivery state does not. */
    reset(): void {
      run = undefined;
      lastReceipt = undefined;
      lostAt = undefined;
    },
  };
}
