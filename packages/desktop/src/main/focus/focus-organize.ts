import { createHash, randomUUID } from "node:crypto";
import {
  FOCUS_LIMITS,
  focusDay,
  focusLine,
  focusRecordKey,
  focusRunBody,
  type FocusChannel,
  type FocusDigestRequest,
  type FocusDigests,
  type FocusExternalFailure,
  type FocusLogCall,
  type FocusLogResult,
  type FocusOrganizeFailure,
  type FocusOrganizeResult,
  type FocusOrganizeStatus,
  type FocusPlan,
  type FocusRunBody,
  type FocusRunReply,
  type FocusSegment,
  type FocusTrigger,
  type FocusUnread,
} from "@cjhyy/code-shell-pet/browser";
import { ExternalReplyError } from "../pet/pet-external-reply-model.js";
import type { ReplyModel } from "../pet/pet-notice-reply-interpreter.js";
import { askModels, ModelTimeoutError, SameModelSkipped } from "../pet/pet-proactive-models.js";
import {
  buildOrganizeBatch,
  ORGANIZE_SYSTEM_PROMPT,
  parseOrganizeAnswer,
  recordOf,
  type OrganizeAnswer,
} from "./focus-organize-prompt.js";

/** Starting an external runtime and waiting for its answer takes far longer than a notice reply. */
export const ORGANIZE_TIMEOUT_MS = 180_000;
export const ORGANIZE_BATCHES_MAX = 3;
/**
 * Longer than the slowest run: reporting the projects takes up to 15 s and
 * reading the excerpts up to 120 s before the first batch, then a batch is two
 * questions of 180 s, each to at most two models, and the claim is renewed
 * before every batch. The worst case, about 870 s, stays under these 900 s.
 */
export const ORGANIZE_LEASE_MS = 15 * 60_000;
/** Segments in one question by size as well: with the Focus list and the days, a question stays near 40k characters. */
export const ORGANIZE_SEGMENT_CHARS = 24_000;
/** Past this, a question lists the Focuses by title only. */
export const ORGANIZE_QUESTION_CHARS = 40_000;

export interface FocusOrganizeDeps {
  /** The log on the Host's storage thread. */
  log<C extends FocusLogCall>(call: C): Promise<FocusLogResult<C>>;
  /** Session excerpts, cut by code on the Host's history reader. */
  digests(request: FocusDigestRequest): Promise<FocusDigests>;
  /**
   * One provider snapshot per question: an external model is never mixed with
   * an API one. "none": no API model is configured; "unavailable": the model
   * chosen for Focus no longer resolves (nothing else is asked instead).
   */
  models(): {
    channel: FocusChannel | "none" | "unavailable" | "settings-unreadable";
    models: readonly ReplyModel[];
  };
  /** Progress or stored results changed; windows read again. */
  changed(): void;
  /** For the log. */
  trace?(event: FocusOrganizeEvent): void;
  now?: () => number;
  newId?: () => string;
  timeoutMs?: number;
  /**
   * Who holds the lease. The same for this app's data folder across restarts
   * (`focusLeaseOwner`), so a lease left by a run that never finished is
   * renewed instead of waited out; a fresh id when not given.
   */
  owner?: string;
}

/** A UUID-shaped lease owner that stays the same for one app data folder. */
export function focusLeaseOwner(userDataPath: string): string {
  const hex = createHash("sha256").update(`focus-lease:${userDataPath}`).digest("hex");
  return hex.slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

/** Sources this run could not read, or read only in part; undefined when it read everything. */
export function focusUnread(digests: FocusDigests): FocusUnread | undefined {
  const external = ["claude", "codex"] as const;
  const failed = external.filter((source) => {
    const state = digests.sources[source];
    return state.enabled && state.error !== undefined;
  });
  const truncated = [
    ...(digests.native?.truncated ? (["codeshell"] as const) : []),
    ...external.filter((source) => digests.sources[source].truncated),
  ];
  if (!failed.length && !truncated.length) return undefined;
  return { ...(failed.length ? { failed } : {}), ...(truncated.length ? { truncated } : {}) };
}

/** What one segment adds to a question, with room for its line already written and its Focus hints. */
function segmentChars(segment: FocusSegment): number {
  return JSON.stringify(segment).length + FOCUS_LIMITS.record + 100;
}

/**
 * At most 20 segments, 7 days and `maxChars` of segments in one question,
 * oldest first. A day stays in one batch when it fits one.
 */
export function cutBatches(
  segments: readonly FocusSegment[],
  maxChars = ORGANIZE_SEGMENT_CHARS,
): FocusSegment[][] {
  const batches: FocusSegment[][] = [];
  let batch: FocusSegment[] = [];
  let days = 0;
  let chars = 0;
  const close = () => {
    if (batch.length) batches.push(batch);
    batch = [];
    days = 0;
    chars = 0;
  };
  for (let start = 0; start < segments.length; ) {
    const day = segments[start]!.day;
    let end = start;
    while (end < segments.length && segments[end]!.day === day) end += 1;
    const group = segments.slice(start, end);
    const size = group.reduce((sum, segment) => sum + segmentChars(segment), 0);
    const alone = group.length <= FOCUS_LIMITS.recordsPerRun && size <= maxChars;
    const fits =
      batch.length + group.length <= FOCUS_LIMITS.recordsPerRun && chars + size <= maxChars;
    if (days >= FOCUS_LIMITS.daysPerRun || (!fits && alone)) close();
    for (const segment of group) {
      const cost = segmentChars(segment);
      if (batch.length >= FOCUS_LIMITS.recordsPerRun || (batch.length && chars + cost > maxChars))
        close();
      if (batch.at(-1)?.day !== day) days += 1;
      batch.push(segment);
      chars += cost;
    }
    start = end;
  }
  close();
  return batches;
}

/**
 * The Host drops what the log would refuse; if a segment still got through,
 * or one (session, day) came twice, its batch would fail on every run and
 * nothing after it would be organized. Left out and counted instead.
 */
function storable(segments: readonly FocusSegment[]): { kept: FocusSegment[]; dropped: number } {
  const keys = new Set<string>();
  const kept = segments.filter((segment) => {
    const key = focusRecordKey(segment.session, segment.day);
    if (keys.has(key)) return false;
    try {
      // The log's own checks, on the record and mark this segment becomes.
      focusRunBody({
        trigger: "manual",
        by: "api",
        newItems: [],
        records: [recordOf(segment, null, segment.session)],
        days: [],
        seen: [{ session: segment.session, at: segment.to }],
        left: 0,
      });
    } catch {
      return false;
    }
    keys.add(key);
    return true;
  });
  return { kept, dropped: segments.length - kept.length };
}

/** What the log is told about a run: counts and how it ended, never a title or a session's text. */
export type FocusOrganizeEvent =
  | ({
      event: "batch";
      trigger: FocusTrigger;
      /** Position among this run's batches, from 1. */
      batch: number;
      batches: number;
      segments: number;
      records: number;
      newItems: number;
      failure?: FocusOrganizeFailure;
    } & Tally)
  | ({ event: "finished" } & FocusOrganizeResult);

/** How one batch's questions went. */
interface Tally {
  channel?: FocusChannel;
  /** 2 when the first answer skipped segments and they were asked about again. */
  questions: number;
  /** Answers that came back, usable or not. */
  answers: number;
  /** How long each unusable answer was, in characters: 0 is a model that returned nothing. */
  rejected: number[];
  /** Segments no answer covered. */
  missing: number;
}

/** `by`: which kind of model failed, when one was asked; `external`: its question's own reason. */
type Failure = {
  code: FocusOrganizeFailure;
  detail?: string;
  by?: FocusChannel;
  external?: FocusExternalFailure;
};
type Answered = { channel: FocusChannel; answer: OrganizeAnswer };
type Stored = Pick<FocusRunBody, "by" | "newItems" | "records" | "days">;

/**
 * CodeShell sessions pinned to an open Focus, the newest pins when there are too
 * many: the Host lists them whatever started them. A pin to an ended Focus fixes
 * nothing, so its session is left to what the Host lists anyway.
 */
function pinnedSessions(plan: FocusPlan): string[] {
  const open = new Set(plan.items.map((item) => item.id));
  return Object.entries(plan.pins)
    .filter(([session, item]) => session.startsWith("codeshell:") && open.has(item))
    .map(([session]) => session)
    .slice(-FOCUS_LIMITS.planSessions);
}

function reason(error: unknown): string | undefined {
  return focusLine(error instanceof Error ? error.message : String(error ?? ""), 300) || undefined;
}

/**
 * One organize run at a time in this process: claim, read what changed, ask
 * in batches, store each batch as its own line. Nothing is stored for a batch
 * that failed, and no later batch runs after it, so a session's "organized up
 * to" mark never passes work that was not written down.
 */
export function createFocusOrganizer(deps: FocusOrganizeDeps) {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? randomUUID;
  // One lease owner for this organizer: runs never overlap here (start() joins one in
  // flight), so a lease a failed release left behind is renewed by the next run instead
  // of reporting this app as busy for up to 15 minutes. Given one per data folder, the
  // same holds after a restart.
  const claim = { owner: deps.owner ?? newId(), ttlMs: ORGANIZE_LEASE_MS };
  let status: FocusOrganizeStatus = { state: "idle" };
  let running: Promise<FocusOrganizeResult> | undefined;
  /** The log can never fail a run. */
  const trace = (event: FocusOrganizeEvent) => {
    try {
      deps.trace?.(event);
    } catch {
      // The run's own result is what matters.
    }
  };

  const changed = () => {
    try {
      deps.changed();
    } catch {
      // A window that cannot be told does not stop the run.
    }
  };

  async function ask(
    plan: FocusPlan,
    segments: readonly FocusSegment[],
    newItemsLeft: number,
    tally: Tally,
  ): Promise<Answered | Failure> {
    const { channel, models } = deps.models();
    if (channel === "settings-unreadable") return { code: channel };
    if (channel === "none") return { code: "no-model" };
    if (channel === "unavailable") return { code: "model-unavailable" };
    tally.channel = channel;
    tally.questions += 1;
    const today = focusDay(now());
    let batch = buildOrganizeBatch(plan, segments, today);
    // Many Focuses with notes and recent lines: every one stays listed, by title only.
    if (batch.user.length > ORGANIZE_QUESTION_CHARS)
      batch = buildOrganizeBatch(
        { ...plan, items: plan.items.map((item) => ({ ...item, note: "", recent: [] })) },
        segments,
        today,
      );
    let answers = 0;
    let failure: unknown;
    const answer = await askModels({
      models,
      systemPrompt: ORGANIZE_SYSTEM_PROMPT,
      user: batch.user,
      parse: (raw) => {
        answers += 1;
        tally.answers += 1;
        const parsed = parseOrganizeAnswer(raw, batch, { newId, newItemsLeft });
        if (!parsed) tally.rejected.push(raw.length);
        return parsed;
      },
      timeoutMs: deps.timeoutMs ?? ORGANIZE_TIMEOUT_MS,
      onError: (error) => {
        // A fallback skipped as the same model says nothing about why that model failed.
        if (!(error instanceof SameModelSkipped)) failure = error;
      },
    });
    if (answer) return { channel, answer };
    // A model that answered in the wrong shape is a different problem from one that never answered.
    if (answers) return { code: "invalid-answer", by: channel };
    // A timeout is told by the error askModels reports, never by its text.
    if (failure instanceof ModelTimeoutError) return { code: "timeout", by: channel };
    // An external question's own reason, so a window can say it in its language; never read from its words.
    const external: FocusExternalFailure | undefined =
      failure instanceof ExternalReplyError ? failure.code : undefined;
    return {
      code: "provider",
      by: channel,
      detail: reason(failure),
      ...(external ? { external } : {}),
    };
  }

  async function organizeBatch(
    plan: FocusPlan,
    segments: readonly FocusSegment[],
    tally: Tally,
  ): Promise<(Stored & { missing: FocusSegment[] }) | Failure> {
    const first = await ask(plan, segments, FOCUS_LIMITS.newItemsPerRun, tally);
    if ("code" in first) return first;
    let { newItems, records, days, missing } = first.answer;
    if (missing.length) {
      // Once more, only about what was skipped; Focuses just made are offered as existing ones.
      const again = await ask(
        {
          ...plan,
          items: [...newItems.map((item) => ({ ...item, note: "", recent: [] })), ...plan.items],
        },
        missing,
        FOCUS_LIMITS.newItemsPerRun - newItems.length,
        tally,
      );
      if (!("code" in again)) {
        const written = new Set(days.map((day) => day.day));
        newItems = [...newItems, ...again.answer.newItems];
        records = [...records, ...again.answer.records];
        // The first answer saw the whole day; a summary from the leftovers does not replace it.
        days = [...days, ...again.answer.days.filter((day) => !written.has(day.day))];
        missing = again.answer.missing;
      }
      tally.missing = missing.length;
      // Still unanswered: a line that exists stays as it is; otherwise the session's title stands in.
      records = [
        ...records,
        ...missing
          .filter((segment) => !plan.records[focusRecordKey(segment.session, segment.day)])
          .map((segment) =>
            recordOf(
              segment,
              null,
              focusLine(segment.title, FOCUS_LIMITS.record) || segment.session,
            ),
          ),
      ];
    }
    return { by: first.channel, newItems, records, days, missing };
  }

  function progress(trigger: FocusTrigger, startedAt: number, batch: number, batches: number) {
    status = {
      state: "running",
      trigger,
      startedAt,
      batch,
      batches,
      ...(status.last ? { last: status.last } : {}),
    };
    changed();
  }

  async function run(trigger: FocusTrigger, startedAt: number): Promise<FocusOrganizeResult> {
    let claimed = false;
    let records = 0;
    let newItems = 0;
    let left = 0;
    let dropped = 0;
    let unread: FocusUnread | undefined;
    const failed = ({ code, detail, by, external }: Failure): FocusOrganizeResult => ({
      status: "failed",
      at: now(),
      trigger,
      code,
      ...(detail ? { detail } : {}),
      ...(by ? { by } : {}),
      ...(external ? { external } : {}),
      records,
      left,
      ...(dropped ? { dropped } : {}),
      ...(unread ? { unread } : {}),
    });
    try {
      let plan: FocusPlan;
      try {
        plan = await deps.log({ type: "plan", now: startedAt, claim });
      } catch (error) {
        // The lease may be stored even though its reply was lost (Main stopped
        // waiting after the store had committed): release it like any other.
        // A release only removes this owner's lease, so an extra one is harmless.
        claimed = true;
        throw error;
      }
      if (plan.busy) return failed({ code: "busy" });
      claimed = true;
      if (plan.full && trigger === "schedule") return failed({ code: "full" });
      // Each question takes its own snapshot; this one only says whether there is a model at all.
      const channel = deps.models().channel;
      if (channel === "settings-unreadable") return failed({ code: channel });
      if (channel === "none") return failed({ code: "no-model" });
      if (channel === "unavailable") return failed({ code: "model-unavailable" });
      let digests: FocusDigests;
      const pinned = pinnedSessions(plan);
      try {
        digests = await deps.digests({
          now: startedAt,
          since: plan.since,
          seen: plan.seen,
          ignored: plan.ignored,
          ...(pinned.length ? { pinned } : {}),
          limit: ORGANIZE_BATCHES_MAX * FOCUS_LIMITS.recordsPerRun,
        });
      } catch (error) {
        // The sessions could not be read; the log is fine.
        return failed({ code: "read", detail: reason(error) });
      }
      unread = focusUnread(digests);
      const usable = storable(digests.segments);
      dropped = usable.dropped;
      if (!usable.kept.length) {
        // Stored even so: "last organized" and what is left stay current.
        await deps.log({
          type: "run",
          run: {
            trigger,
            by: channel,
            newItems: [],
            records: [],
            days: [],
            seen: [],
            left: digests.left,
          },
        });
        return {
          status: "empty",
          at: now(),
          trigger,
          ...(dropped ? { dropped } : {}),
          ...(unread ? { unread } : {}),
        };
      }
      const batches = cutBatches(usable.kept).slice(0, ORGANIZE_BATCHES_MAX);
      left = digests.left + usable.kept.length;
      const sessions = new Set<string>();
      // One cursor per session: after an unanswered day, a later answer
      // (even in another batch) must not make the gap unreachable.
      const deferred = new Set<string>();
      /** Focuses the stored records went to. */
      const reached = new Set<string>();
      for (const [index, all] of batches.entries()) {
        progress(trigger, startedAt, index + 1, batches.length);
        // Renew the claim and see what the owner, and the last batch, changed since the plan
        // was read: a line the owner dropped meanwhile must not reach the model as `already`.
        plan = await deps.log({ type: "plan", now: now(), claim });
        if (plan.busy) return failed({ code: "busy" });
        // A session ignored since the excerpts were read is not told to a model.
        const ignored = new Set(plan.ignored);
        const eligible = all.filter((segment) => !ignored.has(segment.session));
        left -= all.length - eligible.length;
        const segments = eligible.filter((segment) => !deferred.has(segment.session));
        if (!segments.length) continue;
        const tally: Tally = { questions: 0, answers: 0, rejected: [], missing: 0 };
        const batch = await organizeBatch(plan, segments, tally);
        const counted = {
          event: "batch" as const,
          trigger,
          batch: index + 1,
          batches: batches.length,
          segments: segments.length,
          ...tally,
        };
        if ("code" in batch) {
          trace({ ...counted, records: 0, newItems: 0, failure: batch.code });
          return failed(batch);
        }
        const { missing, ...stored } = batch;
        const seen = new Map<string, number>();
        const skipped = new Set<string>();
        const deferredDays = new Set<string>();
        let advanced = 0;
        for (const segment of segments) {
          if (deferred.has(segment.session)) {
            skipped.add(focusRecordKey(segment.session, segment.day));
            deferredDays.add(segment.day);
            continue;
          }
          if (missing.includes(segment)) {
            deferred.add(segment.session);
            continue;
          }
          seen.set(segment.session, Math.max(seen.get(segment.session) ?? 0, segment.to));
          advanced++;
        }
        // A title can stand in for a missing answer, but it is not a receipt.
        // Leave later records to the retry, including any new Focus they alone used.
        stored.records = stored.records.filter(
          (r) => !skipped.has(focusRecordKey(r.session, r.day)),
        );
        // A summary can describe the withheld rows. Keep the previous one until retry.
        stored.days = stored.days.filter(({ day }) => !deferredDays.has(day));
        let saved: FocusRunReply;
        try {
          saved = await deps.log({
            type: "run",
            run: {
              trigger,
              ...stored,
              seen: [...seen].map(([session, at]) => ({ session, at })),
              left: left - advanced,
            },
          });
        } catch (error) {
          trace({ ...counted, records: 0, newItems: 0, failure: "storage" });
          throw error;
        }
        trace({ ...counted, records: saved.records, newItems: saved.newItems });
        left -= advanced;
        records += saved.records;
        newItems += saved.newItems;
        for (const item of saved.items) reached.add(item);
        for (const segment of segments) sessions.add(segment.session);
      }
      return {
        status: "done",
        at: now(),
        trigger,
        sessions: sessions.size,
        records,
        newItems,
        items: reached.size,
        left,
        ...(dropped ? { dropped } : {}),
        ...(unread ? { unread } : {}),
      };
    } catch (error) {
      return failed({ code: "storage", detail: reason(error) });
    } finally {
      if (claimed) await deps.log({ type: "release", owner: claim.owner }).catch(() => undefined);
    }
  }

  return {
    /** A run already in flight is joined, never repeated. */
    start(trigger: FocusTrigger): Promise<FocusOrganizeResult> {
      if (running) return running;
      const startedAt = now();
      progress(trigger, startedAt, 0, 0);
      running = run(trigger, startedAt)
        .then((last) => {
          status = { state: "idle", last };
          trace({ event: "finished", ...last });
          return last;
        })
        .finally(() => {
          running = undefined;
          changed();
        });
      return running;
    },
    status: (): FocusOrganizeStatus => status,
  };
}

export type FocusOrganizer = ReturnType<typeof createFocusOrganizer>;
