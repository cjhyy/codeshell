import {
  FOCUS_LIMITS,
  focusCwd,
  focusDay,
  focusLine,
  type FocusSegment,
  type FocusSegmentState,
  type FocusSource,
} from "@cjhyy/code-shell-pet/browser";

export const FOCUS_PROMPT_MAX = 240;
export const FOCUS_REPLY_MAX = 600;
export const FOCUS_PROMPTS_PER_SEGMENT = 4;

/** One message of a session, already reduced to who said it, what and when. */
export interface FocusEntry {
  role: "user" | "assistant";
  text: string;
  at: number;
}

export interface FocusSegmentSession {
  session: string;
  source: FocusSource;
  title: string;
  project?: string;
  /** A Claude Code or Codex session's folder, so its records can open it again. */
  cwd?: string;
  /** The session's state now; only its latest day carries it. */
  state: FocusSegmentState;
  /** The read started inside the file, so the oldest new activity may be missing. */
  partial: boolean;
}

/**
 * Cut a session's messages after `after` into one segment per local day. No
 * model and no reading of meaning: a few of the owner's own messages and the
 * day's last reply, each scrubbed and bounded.
 *
 * The mark is a time, and a time cannot tell every message apart: one written
 * after the read but stamped in the mark's own millisecond is skipped, and one
 * stamped after the clock was set back lands at or before the mark and is
 * never organized. Flooring times never repeats a message.
 */
export function focusSegments(
  session: FocusSegmentSession,
  entries: readonly FocusEntry[],
  options: {
    after: number;
    dayOf?: (at: number) => string;
    scrub?: (text: string) => string;
  },
): FocusSegment[] {
  const dayOf = options.dayOf ?? focusDay;
  const scrub = options.scrub ?? ((text: string) => text);
  const days = new Map<string, FocusEntry[]>();
  // The log only takes whole, non-negative, safe-integer times.
  const whole = entries
    .map((entry) => ({ ...entry, at: Math.floor(entry.at) }))
    .filter((entry) => Number.isSafeInteger(entry.at) && entry.at >= 0);
  for (const entry of whole.sort((a, b) => a.at - b.at)) {
    if (entry.at <= options.after || !entry.text.trim()) continue;
    const day = dayOf(entry.at);
    const rows = days.get(day);
    if (rows) rows.push(entry);
    else days.set(day, [entry]);
  }
  const ordered = [...days.keys()].sort();
  const title = focusLine(scrub(session.title), FOCUS_LIMITS.sessionTitle) || session.session;
  const project = focusLine(session.project, FOCUS_LIMITS.project);
  // A CodeShell session opens by its id; a folder the log would refuse is left out.
  const cwd = session.source === "codeshell" ? undefined : focusCwd(session.cwd);
  return ordered.map((day, index) => {
    const rows = days.get(day)!;
    const asked = rows.filter((row) => row.role === "user");
    const half = FOCUS_PROMPTS_PER_SEGMENT / 2;
    const shown =
      asked.length > FOCUS_PROMPTS_PER_SEGMENT
        ? [...asked.slice(0, half), ...asked.slice(-half)]
        : asked;
    const answered = rows.filter((row) => row.role === "assistant").at(-1);
    const reply = answered ? focusLine(scrub(answered.text), FOCUS_REPLY_MAX) : "";
    return {
      session: session.session,
      source: session.source,
      day,
      title,
      ...(project ? { project } : {}),
      ...(cwd ? { cwd } : {}),
      prompts: shown.map((row) => focusLine(scrub(row.text), FOCUS_PROMPT_MAX)).filter(Boolean),
      ...(reply ? { reply } : {}),
      state: index === ordered.length - 1 ? session.state : "unknown",
      partial: session.partial && index === 0,
      from: rows[0]!.at,
      to: rows.at(-1)!.at,
    };
  });
}
