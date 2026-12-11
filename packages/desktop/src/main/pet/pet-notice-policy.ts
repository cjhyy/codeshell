import type {
  NoticeAttention,
  NoticeChannel,
  NoticeChannelReadiness,
} from "@cjhyy/code-shell-pet/protocol";

/** Readiness of one bound IM gateway channel; same values as the rule protocol. */
export type ImReadiness = NoticeChannelReadiness;

export type NoticePriority = "P0" | "P1" | "P2";

export const DEFAULT_MAX_PER_HOUR = 6;
export const DEFAULT_MAX_P0_PER_HOUR = 12;

/**
 * Notice kinds whose moment the owner chose (a follow-up they scheduled).
 * Like a decision request they are never held for quiet hours or the P1/P2
 * hourly cap; they count against the P0 hourly backstop instead.
 */
const OWNER_TIMED_KINDS: ReadonlySet<string> = new Set(["followup.due"]);

export function isOwnerTimedKind(kind: string): boolean {
  return OWNER_TIMED_KINDS.has(kind);
}

/**
 * Notices that are a message of their own (Mimi's briefs and heartbeat):
 * held by quiet hours or a cap, they go out again whole, never folded into a
 * one-line digest entry.
 */
const STANDALONE_KINDS: ReadonlySet<string> = new Set([
  "brief.morning",
  "brief.evening",
  "heartbeat",
]);

export function isStandaloneKind(kind: string): boolean {
  return STANDALONE_KINDS.has(kind);
}

/** A P0, or an owner-timed notice: exempt from quiet hours, counted in the P0 backstop. */
export function usesP0Budget(notice: { priority: NoticePriority; kind: string }): boolean {
  return notice.priority === "P0" || isOwnerTimedKind(notice.kind);
}

export interface RouteNotice {
  /** P0 needs the owner's decision, P1 is a result / follow-up, P2 a greeting / digest. */
  priority: NoticePriority;
  /** The owner chose this moment (a follow-up): routed like a P0 for quiet hours and caps. */
  ownerTimed?: boolean;
  dedupeKey: string;
  attention: NoticeAttention;
  importance?: boolean;
  channel: NoticeChannel;
  /** Only the all-sessions system rule matched: notify only while the owner is away. */
  requiresAway?: boolean;
  /**
   * The answer to something the owner asked for (an IM-started task's result)
   * or a notice carrying media: never held for quiet hours or the hourly cap.
   */
  immediate?: boolean;
}

/** What the policy needs from the dedupe index; a `ReadonlySet<string>` satisfies it. */
export interface DedupeLookup {
  has(dedupeKey: string): boolean;
}

export interface RouteState {
  now: number;
  present: boolean;
  /**
   * Local wall-clock "HH:MM" window, half-open [start, end). May cross
   * midnight (start > end). start === end, null, or a malformed time disables it.
   */
  quietHours: { start: string; end: string } | null;
  /**
   * Minutes EAST of UTC for the owner's local time at `now` (UTC+8 → 480).
   * The caller passes `-new Date(now).getTimezoneOffset()` per decision, so
   * DST is handled by sampling the offset at the instant being routed.
   */
  timezoneOffsetMin: number;
  /** P1/P2 IM sends in the current local clock hour. */
  sentThisHour: number;
  /** P0 IM sends in the current local clock hour. */
  p0SentThisHour: number;
  maxPerHour: number;
  maxP0PerHour: number;
  seenDedupeKeys: DedupeLookup;
  /** Bound IM channels in display order (string keys; insertion order is the order). */
  imReady: Readonly<Record<string, ImReadiness>>;
  /** The channel the owner last used to message Mimi. */
  lastInboundChannel?: string;
  /**
   * The owner's temporary silence ("两小时别推"), epoch ms: until then only
   * decisions and immediate answers go out. See {@link isSnoozed}.
   */
  snoozedUntil?: number | null;
}

/** A snooze lasts at most a day; a stored end further away is not honoured. */
export const MAX_SNOOZE_MS = 24 * 60 * 60_000;

/** Whether the owner's snooze holds at `state.now` (ended, absent or implausible: no). */
export function isSnoozed(state: Pick<RouteState, "now" | "snoozedUntil">): boolean {
  const until = state.snoozedUntil;
  return (
    typeof until === "number" && until > state.now && until - state.now <= MAX_SNOOZE_MS + 60_000
  );
}

/** Stable, machine-readable reasons; callers and logs may switch on these. */
export type RouteReason =
  | "duplicate"
  | "muted"
  | "unimportant"
  | "importance-unknown"
  | "digest-attention"
  | "p0-cap"
  | "quiet-hours"
  | "hourly-cap"
  /** The owner snoozed pushes for a while; held for the digest when it ends. */
  | "snoozed"
  /** Router-only: a P1 for a Session that already got an IM within the merge window. */
  | "merge-window"
  /** Router-only: the router was disposed; nothing was recorded or sent. */
  | "disposed"
  /** Router-only: a notice with media is shown now instead of being digested. */
  | "media-not-digested"
  /** Router-only: a bound Session's reply already told that conversation; desktop only. */
  | "bound-reply-delivered"
  /** Router-only: the owner put the notice off; its held copy goes out at its time. */
  | "deferred"
  /** Router-only: one of Mimi's own messages (SendMessage), never routed by this policy. */
  | "mimi-message"
  | "desktop-channel"
  | "named-im"
  | "im-unbound"
  | "im-unavailable-queued"
  | "present-desktop"
  | "requires-away-present"
  | "away-last-inbound"
  | "away-first-ready"
  | "no-im-available";

export interface RouteDecision {
  /**
   * - im: send to `im` only; both: send to `im` and show on the desktop;
   * - desktop: show on the desktop; digest: hold for the next digest;
   * - record: keep in the ledger only; drop: do nothing (already handled).
   */
  outlet: "im" | "desktop" | "both" | "digest" | "record" | "drop";
  im?: string;
  /** An IM send to `im` was wanted but is impossible now; the router queues it. */
  queued?: boolean;
  reason: RouteReason;
}

const MINUTES_PER_DAY = 24 * 60;
const HH_MM = /^([01]\d|2[0-3]):([0-5]\d)$/u;

function parseClock(value: string): number | undefined {
  const match = HH_MM.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : undefined;
}

/** The host's offset east of UTC at that instant (DST-aware), in minutes. */
export function hostTimezoneOffsetMin(ms: number): number {
  return -new Date(ms).getTimezoneOffset() || 0;
}

/** Minutes since local midnight, in [0, 1440). */
export function localMinuteOfDay(now: number, timezoneOffsetMin: number): number {
  const minutes = Math.floor(now / 60_000) + Math.trunc(timezoneOffsetMin);
  return ((minutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
}

/**
 * Index of the local clock hour containing `ms`, using the same offset math
 * as quiet hours. Two instants with the same index are "the same hour" for
 * the hourly caps; across a DST fall-back the repeated wall-clock hour maps
 * to one index, so it shares one budget.
 */
export function localHourIndex(ms: number, timezoneOffsetMin: number): number {
  return Math.floor((ms + Math.trunc(timezoneOffsetMin) * 60_000) / 3_600_000);
}

export function isInQuietHours(
  window: RouteState["quietHours"],
  now: number,
  timezoneOffsetMin: number,
): boolean {
  if (!window) return false;
  const start = parseClock(window.start);
  const end = parseClock(window.end);
  if (start === undefined || end === undefined || start === end) return false;
  const minute = localMinuteOfDay(now, timezoneOffsetMin);
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/**
 * The next moment quiet hours begin after `now` (a whole minute); Infinity
 * without a window. A notice sent outside quiet hours is not redelivered
 * after this: its outbox delivery expires and the digest takes it.
 */
export function nextQuietHoursStart(
  window: RouteState["quietHours"],
  now: number,
  timezoneOffsetMin: number,
): number {
  if (!window) return Number.POSITIVE_INFINITY;
  const start = parseClock(window.start);
  const end = parseClock(window.end);
  if (start === undefined || end === undefined || start === end) return Number.POSITIVE_INFINITY;
  const minute = localMinuteOfDay(now, timezoneOffsetMin);
  const ahead = (start - minute + MINUTES_PER_DAY) % MINUTES_PER_DAY || MINUTES_PER_DAY;
  return (Math.floor(now / 60_000) + ahead) * 60_000;
}

function usable(state: RouteState, channel: string | undefined): channel is string {
  if (channel === undefined || !Object.hasOwn(state.imReady, channel)) return false;
  return state.imReady[channel] !== "unavailable";
}

/**
 * Decide where one notice goes. Pure: the router gathers the state, calls
 * this, and records the decision in the ledger.
 *
 * Nothing is ever lost to throttling: over-cap and quiet-hours notices go to
 * the digest. Quiet-hours exemption depends only on the notice type (P0),
 * never on its text. Session-rule importance is judged before the routing lock.
 */
export function route(notice: RouteNotice, state: RouteState): RouteDecision {
  if (state.seenDedupeKeys.has(notice.dedupeKey)) return { outlet: "drop", reason: "duplicate" };
  if (notice.attention === "muted") return { outlet: "record", reason: "muted" };
  if (notice.attention === "digest") return { outlet: "digest", reason: "digest-attention" };
  if (
    notice.attention === "important" &&
    notice.priority !== "P0" &&
    !notice.immediate &&
    !notice.ownerTimed
  ) {
    if (notice.importance === false) return { outlet: "record", reason: "unimportant" };
    if (notice.importance === undefined) return { outlet: "digest", reason: "importance-unknown" };
  }
  // The owner's own "not now" outranks the moment they once chose for a follow-up.
  if (notice.priority !== "P0" && !notice.immediate && isSnoozed(state))
    return { outlet: "digest", reason: "snoozed" };
  if (notice.priority === "P0" || notice.ownerTimed) {
    if (state.p0SentThisHour >= state.maxP0PerHour) return { outlet: "digest", reason: "p0-cap" };
  } else if (!notice.immediate) {
    if (isInQuietHours(state.quietHours, state.now, state.timezoneOffsetMin))
      return { outlet: "digest", reason: "quiet-hours" };
    if (state.sentThisHour >= state.maxPerHour) return { outlet: "digest", reason: "hourly-cap" };
  }
  // "Only while I'm away" holds whatever channel the rule names.
  if (notice.requiresAway && state.present)
    return { outlet: "record", reason: "requires-away-present" };

  if (notice.channel === "desktop") return { outlet: "desktop", reason: "desktop-channel" };
  if (notice.channel !== "auto") {
    // A channel the owner named wins over presence. An unbound channel will
    // not come back by itself, so it is not queued; a bound but unavailable
    // one is queued for when it reconnects.
    if (!Object.hasOwn(state.imReady, notice.channel))
      return { outlet: "desktop", reason: "im-unbound" };
    return usable(state, notice.channel)
      ? { outlet: "both", im: notice.channel, reason: "named-im" }
      : { outlet: "desktop", im: notice.channel, queued: true, reason: "im-unavailable-queued" };
  }

  if (state.present) return { outlet: "desktop", reason: "present-desktop" };
  if (usable(state, state.lastInboundChannel))
    return { outlet: "im", im: state.lastInboundChannel, reason: "away-last-inbound" };
  const first = Object.keys(state.imReady).find((channel) => usable(state, channel));
  if (first !== undefined) return { outlet: "im", im: first, reason: "away-first-ready" };
  return { outlet: "desktop", reason: "no-im-available" };
}
