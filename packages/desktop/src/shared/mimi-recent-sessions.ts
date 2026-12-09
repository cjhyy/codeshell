/** Mimi workbench "recent sessions": external CLI sessions read on demand. */

export type MimiRecentSource = "claude" | "codex";
export type MimiRecentRange = 1 | 3 | 7;
/** Only states a CLI reports structurally; absent when nothing reliable is known. */
export type MimiRecentStatus = "running" | "waiting" | "idle";

export interface MimiRecentExternalSession {
  source: MimiRecentSource;
  /** Claude Code session id or Codex thread id. */
  sessionId: string;
  cwd: string;
  title: string;
  lastActiveAt: number;
  status?: MimiRecentStatus;
  /** Raw `waitingFor` reported by `claude agents --json`, e.g. "permission prompt". */
  waitingFor?: string;
  latest?: { role: "user" | "assistant"; text: string };
}

export interface MimiRecentSourceState {
  enabled: boolean;
  /** A read failure for this source; other sources still return rows. */
  error?: string;
}

export interface MimiRecentSessionsSnapshot {
  refreshedAt: number;
  sinceDays: MimiRecentRange;
  sources: Record<MimiRecentSource, MimiRecentSourceState>;
  sessions: MimiRecentExternalSession[];
}

export interface MobileRecentActivitySnapshot {
  nativeSessions: import("@cjhyy/code-shell-core").MobileSessionMeta[];
  external: MimiRecentSessionsSnapshot | null;
  refreshedAt: number;
  errors: string[];
}

export type MimiRecentSummarySource = "codeshell" | MimiRecentSource;

/** One visible workbench row, as the user sees it, sent to the summary model. */
export interface MimiRecentSummaryRow {
  source: MimiRecentSummarySource;
  title: string;
  project?: string;
  status?: string;
  lastActiveAt: number;
  latest?: string;
}

export interface MimiRecentSummary {
  text: string;
  generatedAt: number;
  rowCount: number;
}

export type MimiRecentSummaryParams =
  | { generate: false }
  | { generate: true; rows: MimiRecentSummaryRow[] };

export const MIMI_RECENT_RANGES: readonly MimiRecentRange[] = [1, 3, 7];

/**
 * First instant of a rolling range of `days` × 24 hours. Every source uses the
 * same window; a calendar-day cut would hide late-night work just after midnight.
 */
export function recentRangeStart(days: number, now: number): number {
  return now - days * 24 * 60 * 60_000;
}

export const MIMI_RECENT_SUMMARY_MAX_ROWS = 40;
export const MIMI_RECENT_SUMMARY_FIELD_MAX = 400;

export interface ExternalSessionPageRequest {
  source: MimiRecentSource;
  before?: number;
  skipped?: number;
}
export interface ExternalSessionPage {
  sessions: MimiRecentExternalSession[];
  enabled: boolean;
  next: ExternalSessionPageRequest | null;
}

export function parseExternalSessionPage(input: unknown): ExternalSessionPageRequest {
  if (!input || typeof input !== "object") throw new TypeError("Invalid session page");
  const { source, before, skipped } = input as ExternalSessionPageRequest;
  if (
    (source !== "claude" && source !== "codex") ||
    (before !== undefined && (!Number.isFinite(before) || before < 0)) ||
    (skipped !== undefined &&
      (before === undefined || !Number.isSafeInteger(skipped) || skipped < 0))
  ) {
    throw new TypeError("Invalid session page");
  }
  return { source, before, skipped };
}
