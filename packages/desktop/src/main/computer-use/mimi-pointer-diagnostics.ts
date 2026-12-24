/**
 * What happened to Mimi's pointer handling after the displays changed.
 *
 * She has been seen visible but impossible to grab after an external display
 * was reconnected, and nothing recorded which side had lost her: no outline
 * from the page, no hit in Main, or no pointer reaching the page. Each round of
 * display changes leaves at most two lines, one with the settled layout and one
 * with the first hover after it. Never a cursor position, screen content or an
 * app name.
 */
export type MimiLayoutReason =
  | "display-added"
  | "display-removed"
  | "display-metrics-changed"
  | "resume"
  | "window-moved";

/** One round ends when the displays have been quiet this long. */
const SETTLE_MS = 2_000;
/** The page answers a hover it can see well within this. */
const RECEIPT_MS = 1_000;

export function createMimiPointerDiagnostics(options: {
  log(event: string, data?: Record<string, unknown>): void;
  /** The state worth recording with a line, read when the line is written. */
  read(): Record<string, unknown>;
}) {
  let layout = 0;
  let round:
    | {
        startedAt: number;
        reasons: Partial<Record<MimiLayoutReason, number>>;
        reports: number;
        rejected: number;
        firstReportMs?: number;
      }
    | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  /** The first hover of this layout: awaited, then waiting for the page. */
  let hover: "awaited" | { pageSawIt: boolean } | undefined;
  let receipt: ReturnType<typeof setTimeout> | undefined;

  function stop() {
    clearTimeout(settle);
    clearTimeout(receipt);
    settle = receipt = undefined;
    round = undefined;
    hover = undefined;
  }

  return {
    changed(reason: MimiLayoutReason) {
      if (!round) {
        stop();
        layout++;
        round = { startedAt: Date.now(), reasons: {}, reports: 0, rejected: 0 };
        hover = "awaited";
      }
      const current = round;
      current.reasons[reason] = (current.reasons[reason] ?? 0) + 1;
      clearTimeout(settle);
      settle = setTimeout(() => {
        round = undefined;
        const { startedAt: _startedAt, ...seen } = current;
        options.log("mimi_pointer_layout", { layout, ...seen, ...options.read() });
      }, SETTLE_MS);
      settle.unref?.();
    },
    /** The page sent its outlines; `accepted` is whether Main could use them. */
    outlines(accepted: boolean) {
      if (!round) return;
      if (accepted) round.reports++;
      else round.rejected++;
      if (accepted) round.firstReportMs ??= Date.now() - round.startedAt;
    },
    /** Main found the cursor on her and asked the window to take the pointer. */
    hit() {
      if (hover !== "awaited") return;
      const waiting = { pageSawIt: false };
      hover = waiting;
      receipt = setTimeout(() => {
        hover = undefined;
        options.log("mimi_pointer_first_hover", {
          layout,
          mainHit: true,
          pageHover: waiting.pageSawIt,
          ...options.read(),
        });
      }, RECEIPT_MS);
      receipt.unref?.();
    },
    /** The page saw the pointer on her; `hit` is what Main made of it. */
    pageHover(hit: boolean) {
      if (hover === "awaited" && !hit) {
        hover = undefined;
        options.log("mimi_pointer_first_hover", {
          layout,
          mainHit: false,
          pageHover: true,
          ...options.read(),
        });
      } else if (typeof hover === "object") hover.pageSawIt = true;
    },
    stop,
  };
}
