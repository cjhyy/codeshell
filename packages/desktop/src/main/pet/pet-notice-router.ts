import type { MimiChatDeliveryUpdate } from "../../shared/mimi-chat.js";
import { dlog } from "../desktop-logger.js";
import type { NoticeActions } from "./pet-notice-action-codes.js";
import {
  chatDeliveryFailure,
  noticeChatRowId,
  resendLabel,
  waitsForOwnerAfter,
} from "./pet-notice-chat.js";
import { composeNoticeBody } from "./pet-notice-compose.js";
import type { NoticeDeferResult } from "./pet-notice-actions.js";
import { deferNotice, isDeferrableKind } from "./pet-notice-defer.js";
import { NoticeDigest } from "./pet-notice-digest.js";
import { NoticeItems } from "./pet-notice-items.js";
import {
  isPromptEnded,
  MAX_DEFERS,
  newNoticeRecordId,
  type NoticeDecisionPrompt,
  type NoticeActionsPatch,
  type NoticeDecisionPromptPatch,
  type NoticeRecord,
  type NoticeSettleStatus,
} from "./pet-notice-ledger.js";
import {
  hostTimezoneOffsetMin,
  isOwnerTimedKind,
  nextQuietHoursStart,
  route,
  usesP0Budget,
  type DedupeLookup,
  type ImReadiness,
  type RouteDecision,
} from "./pet-notice-policy.js";
import {
  errorText,
  imTarget,
  matchesConversation,
  noticeDeliveryKey,
  noticeFromRecord,
  normalizeSettings,
  packFacts,
  pinToRoute,
  IM_SEND_TIMEOUT,
  sendWithTimeout,
  staleReason,
  unpackFacts,
  type DecisionPromptRecord,
  type NoticeActionRecord,
  type NoticeConversation,
  type NoticeDecisionPrompts,
  type NoticeImPayload,
  type NoticeMedia,
  type NoticeOutboxOutcome,
  type NoticeOutboxState,
  type NoticeRefusalReason,
  type NoticeSubmitResult,
  type NoticeRouterSettings,
  type NoticeSubmission,
  type NoticeTarget,
  type PetNoticeRouterOptions,
} from "./pet-notice-types.js";

export type * from "./pet-notice-types.js";

const DEFAULT_IM_TIMEOUT_MS = 30_000;
/** A chat write that has not answered by then is given up (the send goes on). */
const CHAT_WRITE_TIMEOUT_MS = 5_000;
const MAX_RULE_IDS = 100;
const NO_KEYS: DedupeLookup = { has: () => false };
const DISPOSED: RouteDecision = { outlet: "drop", reason: "disposed" };
/**
 * A route notice's gateway outbox keeps the file paths and may deliver after
 * the router saw "accepted" (the gateway was stopped); its frozen copies stay
 * this long, or until the record leaves the ledger.
 */
export const ROUTE_MEDIA_RETENTION_MS = 7 * 24 * 60 * 60_000;
const MEDIA_RELEASED: ReadonlySet<NoticeSettleStatus> = new Set(["accepted", "revoked", "unknown"]);
/** How long the gateway outbox keeps trying an owner notice (a route reply: a day). */
export const OWNER_OUTBOX_TTL_MS = 30 * 60_000;
export const ROUTE_OUTBOX_TTL_MS = 24 * 60 * 60_000;

/** A result opens the P1 merge window for its Session; progress reports and follow-ups do not. */
/** A Goal pause or open Goal question (a blocked notice without a decision request). */
function isGoalPauseNotice(record: NoticeRecord): boolean {
  return (
    (record.kind === "session.blocked" || record.kind === "session.paused") &&
    record.requestId === undefined
  );
}

function opensMergeWindow(notice: NoticeSubmission): boolean {
  return (
    notice.priority === "P1" && notice.kind !== "session.report" && !isOwnerTimedKind(notice.kind)
  );
}

function payloadOf(notice: NoticeSubmission, expiresAt?: number): NoticeImPayload {
  const nonDirect = notice.facts.nonDirectBody;
  return {
    kind: notice.kind,
    ...(notice.media ? { media: notice.media } : {}),
    ...(typeof nonDirect === "string" && nonDirect ? { nonDirectBody: nonDirect } : {}),
    ...(expiresAt !== undefined && Number.isFinite(expiresAt) ? { expiresAt } : {}),
  };
}

interface NoticePlan {
  decision: RouteDecision;
  /** Show on the desktop even though the decision is not desktop/both (P0 held, merged `both`). */
  alsoDesktop: boolean;
  recordId?: string;
  claim?: { channel: string; key: string };
  /** The IM text when the plan changed it (an open item's ①② label). */
  body?: string;
  /** The decision could not be recorded or claimed; only desktop delivery is safe. */
  ledgerFailed: boolean;
}

/** Route and record notices before handing them to their desktop or IM outlet. */
export class PetNoticeRouter implements NoticeDecisionPrompts {
  private readonly now: () => number;
  private readonly schedule: (callback: () => void, delay: number) => unknown;
  private readonly cancel: (timer: unknown) => void;
  private readonly log: (event: string, data: Record<string, unknown>) => void;
  private readonly digest?: NoticeDigest;
  /** Latest P1 IM claim per Session, for the P1 merge window (in memory only). */
  private readonly lastImSendAt = new Map<string, number>();
  /** Records this process is sending right now; startup recovery must not resend them. */
  private readonly sending = new Set<string>();
  /** Records revoked while their send was being written: withdrawn as soon as it lands. */
  private readonly revokeOnLanding = new Map<string, string>();
  /** Young claims recovery left because the outbox was not ready to answer. */
  private readonly awaitingOutbox = new Set<string>();
  /** Outbox results that arrived before their send was recorded as enqueued (by delivery key). */
  private readonly earlyResults = new Map<
    string,
    {
      outcome: NoticeOutboxOutcome;
      error: string | undefined;
      reason: NoticeRefusalReason | undefined;
    }
  >();
  /** Queued records resendMissed is sending right now (another inbound message skips them). */
  private readonly replaying = new Set<string>();
  /** Records whose files are being frozen or submitted; the startup sweep keeps them. */
  private readonly freezing = new Set<string>();
  private readonly judging = new Map<string, Promise<boolean | undefined>>();
  private decisionQueue: Promise<unknown> = Promise.resolve();
  private recovered?: Promise<void>;
  private disposed = false;
  private readonly items: NoticeItems;

  constructor(private readonly options: PetNoticeRouterOptions) {
    this.now = options.now ?? Date.now;
    this.schedule = options.setTimeout ?? ((callback, delay) => setTimeout(callback, delay));
    this.cancel =
      options.clearTimeout ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
    this.log = options.log ?? ((event, data) => dlog("main", event, data));
    this.items = new NoticeItems({
      ...(options.ledger ? { ledger: options.ledger } : {}),
      now: this.now,
      log: this.log,
      revoke: (matches, reason) => this.revokeWaiting(matches, reason),
    });
    if (options.ledger) {
      this.digest = new NoticeDigest({
        ledger: options.ledger,
        now: this.now,
        setTimeout: this.schedule,
        clearTimeout: this.cancel,
        window: (now) => {
          const settings = this.settings();
          return {
            quietHours: settings.quietHours,
            maxPerHour: settings.maxPerHour,
            maxP0PerHour: settings.maxP0PerHour,
            mergeWindowMs: settings.mergeWindowSec * 1_000,
            timezoneOffsetMin: this.offset(now),
            digestSlots: settings.digestSlots,
            snoozedUntil: settings.snoozeUntil,
          };
        },
        resend: (record) => this.resendHeld(record),
        unpack: (record) => unpackFacts(record.facts),
        stale: (record, now) => staleReason(record, now, this.options),
        submit: (digest) =>
          this.submit({
            // Held follow-ups go out as one follow-up reminder: past quiet hours, on the P0 backstop.
            ...(digest.timed
              ? { kind: "followup.due", priority: "P1", facts: { title: "到点的跟进" } }
              : {
                  kind: "digest",
                  priority: "P2",
                  facts: { title: "你不在时", summary: `${digest.count} 条` },
                }),
            dedupeKey: digest.dedupeKey,
            ruleIds: digest.ruleIds,
            attention: "always",
            channel: digest.channel,
            target: digest.target,
            body: digest.body,
          }),
        settle: (id, status, error) => this.settleQuietly(id, status, error),
        log: this.log,
      });
    }
  }

  /** Route one notice, record the decision, and act on it. */
  async submit(notice: NoticeSubmission): Promise<RouteDecision> {
    return (await this.submitWithOutcome(notice)).decision;
  }

  /** {@link submit}, also reporting whether this submission's IM send was accepted. */
  async submitWithOutcome(notice: NoticeSubmission): Promise<NoticeSubmitResult> {
    if (!this.disposed && this.recovered) await this.recovered;
    if (this.disposed) {
      if (notice.claimedChatReply) throw Error("Mimi task reply router is closed");
      return { decision: DISPOSED };
    }
    const body = composeNoticeBody(notice.kind, notice.facts, notice.body);
    // Files are copied before the decision queue, so a slow copy never holds up another notice.
    const frozen = await this.freezeMedia(notice);
    const armed = this.items.arm(frozen.notice, body, frozen.id);
    let judgement: Promise<boolean | undefined> | undefined;
    try {
      if (
        notice.attention === "important" &&
        notice.priority !== "P0" &&
        !isOwnerTimedKind(notice.kind) &&
        !notice.reply &&
        !notice.media &&
        !notice.boundReplyDelivered
      ) {
        judgement = this.judging.get(notice.dedupeKey);
        if (!judgement) {
          judgement = this.judgeImportance(notice);
          this.judging.set(notice.dedupeKey, judgement);
        }
      }
      const importance = await judgement;
      if (this.disposed) return { decision: DISPOSED };
      const plan = await this.serially(() =>
        this.plan(armed.notice, armed.body, armed.id, armed.actions, importance),
      );
      const sent = await this.deliver(armed.notice, armed.body, plan, body);
      return { decision: plan.decision, ...(sent ? { sent } : {}) };
    } finally {
      if (judgement && this.judging.get(notice.dedupeKey) === judgement)
        this.judging.delete(notice.dedupeKey);
      if (frozen.id !== undefined) {
        this.freezing.delete(frozen.id);
        await this.releaseMediaIfDone(frozen.id);
      }
    }
  }

  /**
   * One of Mimi's own messages (SendMessage) to the owner target she picked.
   * Not a notice: no routing policy and no desktop copy. Only its IM send,
   * which is recorded, shown in her chat, settled and resent like any other
   * (design: mimi-chat-log §7). Accepted = in the gateway outbox.
   */
  async sendMessage(message: {
    channel: string;
    targetId: string;
    text: string;
    media?: NoticeMedia;
  }): Promise<"accepted" | "failed" | "unknown"> {
    if (!this.disposed && this.recovered) await this.recovered;
    if (this.disposed) throw Error("Mimi message router is closed");
    const notice: NoticeSubmission = {
      kind: "mimi.message",
      priority: "P1",
      dedupeKey: `message:${newNoticeRecordId()}`,
      ruleIds: [],
      facts: {},
      attention: "always",
      channel: message.channel,
      target: { kind: "owner", targetId: message.targetId },
      body: message.text,
      reply: true,
      ...(message.media && { media: message.media }),
    };
    const frozen = await this.freezeMedia(notice);
    try {
      const plan = await this.serially(() =>
        this.plan(frozen.notice, message.text, frozen.id, undefined, undefined, {
          outlet: "im",
          im: message.channel,
          reason: "mimi-message",
        }),
      );
      if (!plan.claim || plan.ledgerFailed) throw Error("Mimi message could not be recorded");
      return (await this.deliver(frozen.notice, message.text, plan)) ?? "failed";
    } finally {
      if (frozen.id !== undefined) {
        this.freezing.delete(frozen.id);
        await this.releaseMediaIfDone(frozen.id);
      }
    }
  }

  private async judgeImportance(notice: NoticeSubmission): Promise<boolean | undefined> {
    try {
      const ledger = this.options.ledger;
      if (ledger) {
        await ledger.load();
        if ((await ledger.routingState(this.now(), notice.dedupeKey)).seen) return;
      }
      return await this.options.judgeImportance?.(notice);
    } catch (error) {
      this.log("pet.notice.importance_unavailable", { error: errorText(error) });
      return undefined;
    }
  }

  /** Copy the notice's files under a record id chosen now; text-only when that fails. */
  private async freezeMedia(
    notice: NoticeSubmission,
  ): Promise<{ notice: NoticeSubmission; id?: string }> {
    const store = this.options.media;
    if (!store || !this.options.ledger || !notice.media?.attachments?.length) return { notice };
    const id = newNoticeRecordId();
    this.freezing.add(id);
    const { media: _original, ...rest } = notice;
    const media = await store.freeze(id, notice.media);
    return { notice: media ? { ...rest, media } : rest, id };
  }

  /** The notice whose open item has this internal code; undefined before the ledger loads. */
  actionRecord(code: string): Promise<NoticeActionRecord | undefined> {
    return this.items.actionRecord(code);
  }

  /** Open items that reached an IM conversation on `channel` (see NoticeItems). */
  openActionItems(channel: string): Promise<NoticeActionRecord[]> {
    return this.items.openActionItems(channel);
  }

  /** Persist an item's use (or a pending link); a used item's waiting copies are withdrawn. */
  useAction(code: string, patch: NoticeActionsPatch): Promise<NoticeActionRecord | undefined> {
    return this.items.useAction(code, patch);
  }

  /** "Not now": keep a copy of the notice with this item for (about) `until` (clamped). */
  async deferNotice(code: string, until: number | undefined): Promise<NoticeDeferResult> {
    const ledger = this.options.ledger;
    if (!ledger || this.disposed) return { ok: false, reason: "failed" };
    return deferNotice(
      {
        ledger,
        useAction: (actionCode, patch) => this.items.useAction(actionCode, patch),
        now: this.now,
        offset: (ms) => this.offset(ms),
        schedule: () => this.digest?.schedule(),
        log: this.log,
      },
      code,
      until,
    );
  }

  /** The Session started another run: its goal / limit / failure items close. */
  async sessionRunStarted(sessionId: string): Promise<void> {
    if (this.disposed) return;
    try {
      await this.options.ledger?.load();
      await this.items.sessionRunStarted(sessionId);
    } catch (error) {
      this.log("pet.notice.ledger_read_failed", { error: errorText(error) });
    }
  }

  /**
   * Whether a record's frozen files may still be sent: it is live (claimed,
   * queued, held) or failed, or it is a route notice the gateway outbox may
   * still deliver from the copies.
   */
  private needsMedia(record: NoticeRecord, now: number): boolean {
    const status = record.delivery?.status;
    if (
      status === "claimed" ||
      status === "enqueued" ||
      status === "queued" ||
      status === "held" ||
      status === "failed"
    )
      return true;
    return (
      status === "accepted" &&
      unpackFacts(record.facts).target.kind === "route" &&
      now - record.createdAt < ROUTE_MEDIA_RETENTION_MS
    );
  }

  /** Delete a record's frozen files once nothing can send them any more. */
  private async releaseMediaIfDone(id: string): Promise<void> {
    const store = this.options.media;
    if (!store) return;
    const record = await this.options.ledger?.get(id);
    if (record && !unpackFacts(record.facts).media?.attachments) return;
    if (record && this.needsMedia(record, this.now())) return;
    await store.release(id);
  }

  /** Startup: drop the folders of records that are gone or can no longer be sent. */
  private async sweepMedia(): Promise<void> {
    const store = this.options.media;
    const ledger = this.options.ledger;
    if (!store || !ledger) return;
    const now = this.now();
    await store.sweep(async (id) => {
      if (this.freezing.has(id) || this.sending.has(id)) return true;
      const record = await ledger.get(id);
      return record !== undefined && this.needsMedia(record, now);
    });
  }

  /** Resolves once decision records are readable (the ledger loaded, or failed to). */
  async decisionsLoaded(): Promise<void> {
    try {
      await this.options.ledger?.load();
    } catch (error) {
      this.log("pet.notice.ledger_read_failed", { error: errorText(error) });
    }
  }

  /** The decision prompt with this reply code, from its record; undefined before the ledger loads. */
  async decisionRecord(code: string): Promise<DecisionPromptRecord | undefined> {
    return (await this.options.ledger?.decisionRows(code))?.[0];
  }
  async decisionRecords(
    only?: (prompt: NoticeDecisionPrompt) => boolean,
  ): Promise<DecisionPromptRecord[]> {
    const seen = new Set<string>();
    return ((await this.options.ledger?.decisionRows()) ?? []).filter((row) => {
      if ((only && !only(row.prompt)) || seen.has(row.code)) return false;
      seen.add(row.code);
      return true;
    });
  }
  async adoptDecision(
    sessionId: string,
    requestId: string,
    dedupeKey: string,
    prompt: NonNullable<NoticeSubmission["prompt"]>,
  ): Promise<DecisionPromptRecord | undefined> {
    const ledger = this.options.ledger;
    if (!ledger) return undefined;
    const related = await ledger.forRequest(sessionId, requestId);
    // The oldest: a later one with the same key is a duplicate the policy dropped.
    const first = related.find(
      (record) => record.dedupeKey === dedupeKey && record.kind === "session.blocked",
    );
    if (!first) return undefined;
    // Prompted already under another code (a new connection for the same
    // request): the normal submission records this one and catches up from
    // the copies; adopting here would never yield a record for this code.
    if (first.prompt && first.prompt.code !== prompt.code) return undefined;
    const escalated = related.some((record) => record.dedupeKey === `${dedupeKey}:away`);
    try {
      await ledger.adoptPrompt(first.id, prompt, escalated ? "escalated" : "desktop");
      return this.decisionRecord(prompt.code);
    } catch (error) {
      this.log("pet.notice.prompt_adopt_failed", { error: errorText(error) });
      return undefined;
    }
  }

  /** Persist one step of a decision prompt's lifecycle through the ledger's write queue. */
  async updateDecision(
    code: string,
    patch: NoticeDecisionPromptPatch,
  ): Promise<DecisionPromptRecord | undefined> {
    const ledger = this.options.ledger;
    const record = await ledger?.byPromptCode(code);
    if (!ledger || !record) return undefined;
    try {
      const next = await ledger.updatePrompt(record.id, patch);
      // An ended decision's prompt must never arrive later: withdraw any copy
      // still in the outbox (or waiting for a channel).
      if (patch.phase && isPromptEnded(patch.phase) && next.sessionId && next.requestId) {
        const { sessionId, requestId } = next;
        await this.revokeWaiting(
          (other) =>
            other.kind === "session.blocked" &&
            other.sessionId === sessionId &&
            other.requestId === requestId,
          patch.phase,
        );
      }
      return this.decisionRecord(code);
    } catch (error) {
      this.log("pet.notice.prompt_update_failed", { phase: patch.phase, error: errorText(error) });
      return undefined;
    }
  }

  /**
   * After a restart, once (later calls share the first run): resend young
   * claims on channels that collapse duplicates (same key, same body), mark
   * the rest `unknown` with a desktop note, expire stale queued notices, and
   * re-arm the digest. Never passes `manualRetry`; skips claims this process
   * is sending itself.
   */
  recover(): Promise<void> {
    this.recovered ??= this.runRecover();
    return this.recovered;
  }

  /**
   * The owner wrote on `channel` in `conversation`, so it can be written to
   * again: every notice queued for it is sent now, oldest first, word for
   * word under a "补发 · HH:MM" line (design: mimi-chat-log §7). Stale ones
   * (decision resolved, expired, already seen on the desktop) are revoked
   * instead. Resolves once each resend is in the gateway outbox (or failed),
   * so the resends go out ahead of Mimi's answer to that message.
   */
  async resendMissed(channel: string, conversation: NoticeConversation): Promise<void> {
    const ledger = this.options.ledger;
    if (!ledger || this.disposed) return;
    if (this.recovered) await this.recovered;
    const now = this.now();
    await this.expireQueued(now);
    const due: NoticeRecord[] = [];
    for (const record of await ledger.queued()) {
      if (record.delivery?.channel !== channel || this.replaying.has(record.id)) continue;
      if (!matchesConversation(unpackFacts(record.facts).target, channel, conversation)) continue;
      const stale = await staleReason(record, now, this.options);
      if (stale) {
        await this.settleQuietly(record.id, "revoked", stale);
        await this.chatResult(record, { state: "failed", reason: "revoked", detail: stale });
        continue;
      }
      this.replaying.add(record.id);
      due.push(record);
    }
    due.sort((a, b) => a.createdAt - b.createdAt);
    try {
      for (const record of due) {
        if (this.disposed) return;
        await this.resendQueued(record, channel, now);
      }
    } finally {
      for (const record of due) this.replaying.delete(record.id);
    }
  }

  /** Send one queued notice again: same record, so the same key and payload, under a resend line. */
  private async resendQueued(record: NoticeRecord, channel: string, now: number): Promise<void> {
    const ledger = this.options.ledger!;
    const notice = noticeFromRecord(record);
    const body = record.body ?? composeNoticeBody(notice.kind, notice.facts);
    this.sending.add(record.id);
    try {
      const { key } = await ledger.claim(record.id, channel, body);
      const target = imTarget(notice.target, channel);
      await this.showInChat(record.id, notice, body, channel, noticeDeliveryKey(key, target));
      const outcome = await this.sendIm(
        record.id,
        channel,
        key,
        target,
        `${resendLabel(record.createdAt, now, (ms) => this.offset(ms))}\n${body}`,
        payloadOf(notice, this.outboxExpiry(notice, target)),
      );
      if (outcome !== "accepted") this.log("pet.notice.resend_failed", { kind: record.kind });
    } catch (error) {
      this.sending.delete(record.id);
      this.log("pet.notice.resend_failed", { kind: record.kind, error: errorText(error) });
    }
  }

  /**
   * A pending decision was resolved (or timed out): revoke its notices that
   * still wait for a channel or the digest, so they are never replayed later.
   */
  async revokeDecision(sessionId: string, requestId: string, reason = "resolved"): Promise<void> {
    await this.revokeWaiting(
      (record) => record.sessionId === sessionId && record.requestId === requestId,
      reason,
    );
  }

  /**
   * The Session's Goal was cleared (or, read back after a restart, is no
   * longer stopped): its goal pauses (blocked notices without a decision
   * request) that still wait for a channel or the digest are moot.
   */
  async revokeSessionBlocked(sessionId: string, reason = "goal-cleared"): Promise<void> {
    await this.revokeWaiting(
      (record) => record.sessionId === sessionId && isGoalPauseNotice(record),
      reason,
    );
  }

  /** Sessions with a goal-pause notice that still waits for a channel, the digest or the outbox. */
  async goalPauseSessions(): Promise<string[]> {
    const ledger = this.options.ledger;
    if (!ledger) return [];
    const waiting = await ledger.waiting();
    return [
      ...new Set(
        waiting.flatMap((record) =>
          isGoalPauseNotice(record) && record.sessionId ? [record.sessionId] : [],
        ),
      ),
    ];
  }

  /** Revoke queued / held notices that match, except those being sent right now. */
  private async revokeWaiting(
    matches: (record: NoticeRecord) => boolean,
    reason: string,
  ): Promise<void> {
    const ledger = this.options.ledger;
    if (!ledger || this.disposed) return;
    try {
      await ledger.load();
    } catch (error) {
      this.log("pet.notice.ledger_read_failed", { error: errorText(error) });
      return;
    }
    // A send being written right now is withdrawn the moment it lands.
    for (const id of this.sending) {
      const sending = await ledger.get(id);
      if (sending && matches(sending)) this.revokeOnLanding.set(id, reason);
    }
    for (const record of await ledger.waiting()) {
      if (!matches(record)) continue;
      if (this.sending.has(record.id)) {
        this.revokeOnLanding.set(record.id, reason);
        continue;
      }
      if (record.delivery?.status === "enqueued") {
        // Withdrawn from the outbox first: once that resolves it is never sent.
        // If it could not be, the record stays enqueued and its result decides.
        try {
          await this.options.outlets?.revoke?.(this.deliveryKeyOf(record));
        } catch (error) {
          this.log("pet.notice.outbox_revoke_failed", {
            kind: record.kind,
            error: errorText(error),
          });
          continue;
        }
      }
      await this.settleQuietly(record.id, "revoked", reason);
      await this.chatResult(record, { state: "failed", reason: "revoked", detail: reason });
    }
  }

  /**
   * A held standalone notice (a brief or heartbeat after quiet hours, a
   * deferred one at its time) goes out again as a new notice with the same
   * text, routed afresh; its dedupe key is the held record's own.
   */
  private resendHeld(record: NoticeRecord): Promise<RouteDecision> {
    const { facts, target, channel = "auto" } = unpackFacts(record.facts);
    // The text without an open item's ①② label (the item code keeps it as nonDirectBody).
    const body = (typeof facts.nonDirectBody === "string" && facts.nonDirectBody) || record.body;
    return this.submit({
      kind: record.kind,
      priority: record.priority,
      dedupeKey: `again:${record.id}`,
      ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
      ruleIds: record.ruleIds,
      facts,
      attention: "always",
      channel,
      target,
      ...(body ? { body } : {}),
      ...(record.deferCount !== undefined ? { deferCount: record.deferCount } : {}),
      // Still put-off-able while under the limit.
      ...(target.kind === "owner" &&
      isDeferrableKind(record.kind) &&
      (record.deferCount ?? 0) < MAX_DEFERS
        ? { actions: { family: "notice" as const } }
        : {}),
    });
  }

  /** The outbox delivery key of a record's (latest) send. */
  private deliveryKeyOf(record: NoticeRecord): string {
    const channel = record.delivery?.channel ?? record.decision?.im ?? "";
    return noticeDeliveryKey(
      record.delivery?.key ?? "",
      imTarget(unpackFacts(record.facts).target, channel),
    );
  }

  /**
   * When the outbox must stop trying one send. An owner P1/P2 never lands
   * in quiet hours on a retry: it expires at their start and the digest takes
   * it. A decision prompt never outlives its decision.
   */
  private outboxExpiry(notice: NoticeSubmission, target: NoticeTarget): number {
    const now = this.now();
    let at = now + (target.kind === "route" ? ROUTE_OUTBOX_TTL_MS : OWNER_OUTBOX_TTL_MS);
    if (notice.expiresAt !== undefined) at = Math.min(at, notice.expiresAt);
    const immediate = notice.reply === true || notice.media !== undefined;
    if (target.kind === "owner" && !usesP0Budget(notice) && !immediate)
      at = Math.min(at, nextQuietHoursStart(this.settings().quietHours, now, this.offset(now)));
    return at;
  }

  /**
   * The gateway outbox settled one delivery: settle the record that made it.
   * Failed (or unauthorized) shows the notice on the desktop and, for the
   * owner, queues it for their next message, when Mimi mentions it. Expired:
   * a P1/P2 goes to the digest (quiet hours began, or the outbox could not
   * deliver in time); a decision prompt is treated as failed. Results for
   * records that already moved on are ignored.
   */
  async applyOutboxResult(
    deliveryKey: string,
    outcome: NoticeOutboxOutcome,
    error?: string,
    reason?: NoticeRefusalReason,
  ): Promise<void> {
    const ledger = this.options.ledger;
    if (!ledger || this.disposed) return;
    if (this.recovered) await this.recovered;
    const record = (await ledger.enqueued()).find(
      (candidate) => this.deliveryKeyOf(candidate) === deliveryKey,
    );
    if (record) {
      await this.settleFromOutbox(record, outcome, error, reason);
      return;
    }
    // Expired into the digest while the relay was still sending it, then
    // delivered after all: it is out of the digest for good.
    if (outcome === "delivered") {
      const held = (await ledger.held()).find(
        (candidate) => this.deliveryKeyOf(candidate) === deliveryKey,
      );
      if (held) {
        await this.settleQuietly(held.id, "accepted");
        await this.chatResult(held, { state: "sent" });
        return;
      }
    }
    // The outbox can answer before this process recorded the send as enqueued.
    for (const id of this.sending) {
      const sending = await ledger.get(id);
      if (sending && this.deliveryKeyOf(sending) === deliveryKey)
        this.earlyResults.set(deliveryKey, { outcome, error, reason });
    }
  }

  /**
   * A failed owner notice waits for the owner's next message on its channel
   * unless the channel refused it outright; a reply in an IM conversation
   * waits only when the conversation (or the bot's login) must be refreshed
   * first. Its chat row says which.
   */
  private async settleFromOutbox(
    record: NoticeRecord,
    outcome: NoticeOutboxOutcome,
    error?: string,
    reason?: NoticeRefusalReason,
  ): Promise<void> {
    const notice = noticeFromRecord(record);
    const body = record.body ?? composeNoticeBody(notice.kind, notice.facts);
    const owner = notice.target.kind !== "route";
    // Shown on the desktop already when the decision was both / desktop.
    const shown = record.decision?.outlet === "desktop" || record.decision?.outlet === "both";
    const immediate = notice.reply === true || notice.media !== undefined;
    switch (outcome) {
      case "delivered":
        await this.settleQuietly(record.id, "accepted");
        // A second claim is a resend: the row says when it finally went out.
        await this.chatResult(record, {
          state: "sent",
          ...((record.delivery?.attempts ?? 1) > 1 && { sentAt: this.now() }),
        });
        return;
      case "revoked":
        await this.settleQuietly(record.id, "revoked", error ?? "revoked");
        await this.chatResult(record, chatDeliveryFailure({ outcome, waiting: false, error }));
        return;
      case "unknown":
        await this.settleQuietly(record.id, "unknown", error);
        await this.chatResult(record, chatDeliveryFailure({ outcome, waiting: false, error }));
        if (!shown) this.showOutcome(notice, body, "unknown");
        return;
      case "expired":
        if (!usesP0Budget(notice) && !immediate && owner && this.digest) {
          await this.settleQuietly(record.id, "held", "outbox-expired");
          await this.chatResult(record, chatDeliveryFailure({ outcome, waiting: false, error }));
          await this.digest.schedule();
          return;
        }
        break;
      case "failed":
      case "unauthorized":
        break;
    }
    this.log("pet.notice.outbox_failed", { kind: record.kind, outcome, ...(reason && { reason }) });
    await this.settleQuietly(record.id, "failed", error ?? outcome);
    // An owner notice the outbox gave up on in time waits for the owner too.
    const waiting = outcome === "expired" ? owner : waitsForOwnerAfter(owner, reason);
    if (waiting) await this.settleQuietly(record.id, "queued", error ?? outcome);
    await this.chatResult(
      record,
      chatDeliveryFailure({ outcome, ...(reason && { reason }), waiting, error }),
    );
    if (!shown) this.showOutcome(notice, body, "failed");
  }

  /** Send the held notices as digests if sending is allowed now; otherwise re-arm. */
  async flushDigest(): Promise<void> {
    if (this.recovered) await this.recovered;
    await this.digest?.flush();
  }

  /** New submissions are dropped; in-flight sends still settle but show nothing. */
  dispose(): void {
    this.disposed = true;
    this.digest?.dispose();
  }

  private async runRecover(): Promise<void> {
    const ledger = this.options.ledger;
    if (!ledger || this.disposed) return;
    const now = this.now();
    let resend: NoticeRecord[];
    try {
      resend = await ledger.recoverOnStartup(now);
    } catch (error) {
      this.log("pet.notice.recover_failed", { error: errorText(error) });
      return;
    }
    for (const record of resend) {
      await this.recoverClaim(record);
    }
    await this.recoverEnqueued();
    await this.expireQueued(now);
    // Claims recovery marked unknown, expired and evicted records lose their files.
    await this.sweepMedia();
    if (!this.disposed) await this.digest?.schedule();
  }

  private async expireQueued(now: number): Promise<void> {
    try {
      const expired = await this.options.ledger!.expireQueued(now);
      for (const record of expired) {
        await this.releaseMediaIfDone(record.id);
        await this.chatResult(record, { state: "failed", reason: "expired" });
      }
    } catch (error) {
      this.log("pet.notice.expire_failed", { error: errorText(error) });
    }
  }

  private serially<T>(task: () => Promise<T>): Promise<T> {
    const run = this.decisionQueue.then(task);
    this.decisionQueue = run.catch(() => undefined);
    return run;
  }

  private settings(): Required<NoticeRouterSettings> {
    try {
      return normalizeSettings(this.options.settings?.());
    } catch (error) {
      this.log("pet.notice.settings_failed", { error: errorText(error) });
      return normalizeSettings(undefined);
    }
  }

  private offset(ms: number): number {
    return (this.options.timezoneOffsetMin ?? hostTimezoneOffsetMin)(ms);
  }

  /** `forced`: a decision made without the policy (one of Mimi's own messages). */
  private async plan(
    notice: NoticeSubmission,
    body: string,
    id?: string,
    actions?: NoticeActions,
    importance?: boolean,
    forced?: RouteDecision,
  ): Promise<NoticePlan> {
    const now = this.now();
    const ledger = this.options.ledger;
    let counts = { sent: 0, p0Sent: 0 };
    let seen = NO_KEYS;
    let ledgerReady = ledger !== undefined;
    if (ledger) {
      try {
        await ledger.load();
        const state = await ledger.routingState(now, notice.dedupeKey);
        counts = state.counts;
        if (state.seen) seen = new Set([notice.dedupeKey]);
      } catch (error) {
        ledgerReady = false;
        this.log("pet.notice.ledger_read_failed", { error: errorText(error) });
      }
    }
    const { decision, alsoDesktop } = forced
      ? { decision: forced, alsoDesktop: false }
      : this.decide(notice, counts, seen, now, importance);
    const plan: NoticePlan = { decision, alsoDesktop, ledgerFailed: true };
    if (!ledger || !ledgerReady) {
      if (notice.claimedChatReply) throw Error("Mimi task reply ledger is unavailable");
      return plan;
    }

    // An open item going out over IM takes its number in that conversation.
    const slotted = await this.items.slot(notice, decision, id, actions);
    if (slotted?.label) {
      body = `${slotted.label}${body}`;
      plan.body = body;
    }

    try {
      const record = await ledger.record(
        {
          kind: notice.kind,
          priority: notice.priority,
          dedupeKey: notice.dedupeKey,
          ...(notice.sessionId !== undefined ? { sessionId: notice.sessionId } : {}),
          ...(notice.requestId !== undefined ? { requestId: notice.requestId } : {}),
          ...(notice.expiresAt !== undefined ? { expiresAt: notice.expiresAt } : {}),
          ruleIds: notice.ruleIds.slice(0, MAX_RULE_IDS),
          facts: packFacts(notice),
          body,
          decision,
          // Only a request's own prompt carries its lifecycle.
          ...(notice.prompt && notice.sessionId !== undefined && notice.requestId !== undefined
            ? { prompt: { ...notice.prompt, ...(slotted ? { slot: slotted.slot } : {}) } }
            : {}),
          ...(actions
            ? { actions: { ...actions, ...(slotted ? { slot: slotted.slot } : {}) } }
            : {}),
          ...(notice.deferCount !== undefined ? { deferCount: notice.deferCount } : {}),
        },
        {
          ...(id !== undefined && { id }),
          ...(notice.claimedChatReply &&
            (decision.outlet === "im" || decision.outlet === "both" || decision.queued) && {
              claimChatReply: true,
            }),
        },
      );
      plan.recordId = record.id;
      if (record.delivery?.status === "claimed" && record.delivery.channel) {
        plan.claim = { channel: record.delivery.channel, key: record.delivery.key };
      }
    } catch (error) {
      this.log("pet.notice.record_failed", { kind: notice.kind, error: errorText(error) });
      if (notice.claimedChatReply) throw error;
      return plan;
    }
    await this.items.recorded(notice, plan.recordId, slotted?.slot);
    if ((decision.outlet !== "im" && decision.outlet !== "both") || !decision.im)
      return { ...plan, ledgerFailed: false };
    // Registered before the claim lands, so a concurrent recovery never sees it as orphaned.
    this.sending.add(plan.recordId);
    try {
      const { key } = plan.claim ?? (await ledger.claim(plan.recordId, decision.im, body));
      // Only a result opens the merge window; a decision prompt, a progress
      // report or a follow-up must not hold back the outcome.
      if (notice.sessionId && opensMergeWindow(notice))
        this.lastImSendAt.set(notice.sessionId, now);
      return { ...plan, claim: { channel: decision.im, key }, ledgerFailed: false };
    } catch (error) {
      this.sending.delete(plan.recordId);
      this.log("pet.notice.claim_failed", { kind: notice.kind, error: errorText(error) });
      return plan;
    }
  }

  private decide(
    notice: NoticeSubmission,
    counts: { sent: number; p0Sent: number },
    seen: DedupeLookup,
    now: number,
    importance?: boolean,
  ): { decision: RouteDecision; alsoDesktop: boolean } {
    const settings = this.settings();
    const imReady: Record<string, ImReadiness> = { ...(this.options.imChannels?.() ?? {}) };
    const routeChannel = notice.target.kind === "route" ? notice.target.route.channel : undefined;
    const pinned = routeChannel !== undefined && notice.channel !== "desktop";
    let channel = notice.channel;
    let lastInbound = this.options.lastInboundChannel?.();
    if (pinned) {
      // The conversation the owner used is the channel. Its gateway outbox is
      // durable and delivers once the channel is back, so it is always usable.
      imReady[routeChannel] = "ready";
      if (channel === "auto") lastInbound = routeChannel;
      else channel = routeChannel;
    }
    const immediate = notice.reply === true || notice.media !== undefined;
    let decision = route(
      {
        priority: notice.priority,
        ...(isOwnerTimedKind(notice.kind) ? { ownerTimed: true } : {}),
        dedupeKey: notice.dedupeKey,
        attention: notice.attention,
        importance: notice.boundReplyDelivered ? true : importance,
        channel,
        ...(notice.requiresAway ? { requiresAway: true } : {}),
        ...(immediate ? { immediate: true } : {}),
      },
      {
        now,
        present: this.options.presence?.isPresent() ?? true,
        quietHours: settings.quietHours,
        timezoneOffsetMin: this.offset(now),
        sentThisHour: counts.sent,
        p0SentThisHour: counts.p0Sent,
        maxPerHour: settings.maxPerHour,
        maxP0PerHour: settings.maxP0PerHour,
        seenDedupeKeys: seen,
        imReady,
        ...(lastInbound !== undefined ? { lastInboundChannel: lastInbound } : {}),
        snoozedUntil: settings.snoozeUntil,
      },
    );
    if (pinned) decision = pinToRoute(decision, routeChannel);
    if (
      notice.boundReplyDelivered === true &&
      (decision.outlet === "im" ||
        decision.outlet === "both" ||
        decision.outlet === "digest" ||
        decision.queued === true)
    )
      decision = { outlet: "desktop", reason: "bound-reply-delivered" };
    // Files are never folded into a one-line digest entry.
    if (notice.media && decision.outlet === "digest")
      decision = { outlet: "desktop", reason: "media-not-digested" };
    // A decision request (or a follow-up) held by the P0 cap still has to be in front of the owner.
    let alsoDesktop = usesP0Budget(notice) && decision.outlet === "digest";
    if (
      notice.priority === "P1" &&
      !isOwnerTimedKind(notice.kind) &&
      !immediate &&
      notice.sessionId &&
      (decision.outlet === "im" || decision.outlet === "both")
    ) {
      const last = this.lastImSendAt.get(notice.sessionId);
      if (last !== undefined && now - last < settings.mergeWindowSec * 1_000) {
        // Merging only spares the IM; a named-channel notice still shows on the desktop.
        alsoDesktop = decision.outlet === "both";
        decision = { outlet: "digest", reason: "merge-window" };
      }
    }
    return { decision, alsoDesktop };
  }

  /** `desktopBody`: the text without reply-code hints (a code is only answered over IM). */
  private async deliver(
    notice: NoticeSubmission,
    body: string,
    plan: NoticePlan,
    desktopBody = body,
  ): Promise<"accepted" | "failed" | "unknown" | undefined> {
    const { decision } = plan;
    body = plan.body ?? body;
    const desktopNow =
      decision.outlet === "desktop" || decision.outlet === "both" || plan.alsoDesktop;
    if (!plan.claim || plan.ledgerFailed) {
      // Never lose a decision request (or a notice meant for the owner now) to the ledger.
      const handled = decision.outlet === "drop" || decision.outlet === "record";
      const fallback =
        plan.ledgerFailed && !handled && (usesP0Budget(notice) || decision.outlet === "im");
      if (desktopNow || fallback) this.showDesktop(notice, desktopBody);
      else if (plan.ledgerFailed && !handled)
        this.log("pet.notice.lost", { kind: notice.kind, priority: notice.priority });
      if (decision.outlet === "digest" && !plan.ledgerFailed && !this.disposed)
        await this.digest?.schedule();
      return undefined;
    }
    if (desktopNow) this.showDesktop(notice, desktopBody);
    const { channel, key } = plan.claim;
    const target = imTarget(notice.target, channel);
    await this.showInChat(plan.recordId!, notice, body, channel, noticeDeliveryKey(key, target));
    const outcome = await this.sendIm(
      plan.recordId!,
      channel,
      key,
      target,
      body,
      payloadOf(notice, this.outboxExpiry(notice, target)),
    );
    if (outcome !== "accepted" && !desktopNow) this.showOutcome(notice, desktopBody, outcome);
    return outcome;
  }

  /**
   * An IM send is a row of Mimi's chat: the row its writer named, or the
   * router's own. Written before the send, so every result finds its key.
   */
  private async showInChat(
    recordId: string,
    notice: NoticeSubmission,
    body: string,
    channel: string,
    deliveryKey: string,
  ): Promise<void> {
    const chat = this.options.chat;
    if (!chat) return;
    const delivery = { channel, state: "sending" as const, key: deliveryKey };
    await this.chatWrite(() =>
      notice.chatRow
        ? chat.setDelivery(notice.chatRow, delivery)
        : chat.notice(noticeChatRowId(recordId), body, delivery),
    );
  }

  /** Write a delivery result to the row of a record's (latest) send. */
  private async chatResult(record: NoticeRecord, update: MimiChatDeliveryUpdate): Promise<void> {
    const chat = this.options.chat;
    if (!chat || !record.delivery?.key) return;
    const key = this.deliveryKeyOf(record);
    await this.chatWrite(() => chat.result(key, update));
  }

  /** A chat write never fails or holds up a notice: it is logged and given up after a while. */
  private async chatWrite(write: () => Promise<unknown>): Promise<void> {
    let timer: unknown;
    try {
      await Promise.race([
        write(),
        new Promise<void>((resolve) => {
          timer = this.schedule(resolve, CHAT_WRITE_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      this.log("pet.notice.chat_write_failed", { error: errorText(error) });
    } finally {
      if (timer !== undefined) this.cancel(timer);
    }
  }

  /** A failed send shows the notice; a send that may have gone out says so. */
  private showOutcome(notice: NoticeSubmission, body: string, outcome: "failed" | "unknown"): void {
    this.showDesktop(notice, outcome === "unknown" ? `可能已发送：${body}` : body);
  }

  /**
   * One IM attempt on a claimed record. A failure leaves an owner notice
   * queued for the channel; a route notice (whose durable queue is the
   * gateway outbox itself) just fails, and the caller shows it on the desktop.
   * A timeout on a channel without idempotent sends may already have reached
   * the owner, so it becomes `unknown` and is never resent automatically; with
   * idempotent sends (and every route publish, keyed by the claim key) the
   * same key makes a resend safe.
   */
  private async sendIm(
    id: string,
    channel: string,
    key: string,
    target: NoticeTarget,
    body: string,
    payload: NoticeImPayload,
  ): Promise<"accepted" | "failed" | "unknown"> {
    this.sending.add(id);
    try {
      const idempotent = this.isIdempotent(channel, target);
      const result = await sendWithTimeout(
        () =>
          this.options.outlets?.im(channel, target, body, idempotent ? key : undefined, payload),
        this.options.imTimeoutMs ?? DEFAULT_IM_TIMEOUT_MS,
        this.schedule,
        this.cancel,
      );
      if (result.accepted) {
        // Written to the gateway outbox: its delivery result settles the record later.
        await this.settleQuietly(id, result.enqueued === true ? "enqueued" : "accepted");
        const early = this.earlyResults.get(noticeDeliveryKey(key, target));
        if (early && result.enqueued === true) {
          this.earlyResults.delete(noticeDeliveryKey(key, target));
          const landed = await this.options.ledger?.get(id);
          if (landed?.delivery?.status === "enqueued")
            await this.settleFromOutbox(landed, early.outcome, early.error, early.reason);
        }
        const revoked = this.revokeOnLanding.get(id);
        if (revoked !== undefined && result.enqueued === true) {
          this.sending.delete(id);
          await this.revokeWaiting((record) => record.id === id, revoked);
        }
        return "accepted";
      }
      this.log("pet.notice.im_failed", { channel, error: result.error });
      const failed = await this.options.ledger?.get(id);
      if (result.error === IM_SEND_TIMEOUT && !idempotent) {
        await this.settleQuietly(id, "unknown", result.error);
        if (failed)
          await this.chatResult(
            failed,
            chatDeliveryFailure({ outcome: "unknown", waiting: false, error: result.error }),
          );
        return "unknown";
      }
      await this.settleQuietly(id, "failed", result.error);
      if (target.kind !== "route") await this.settleQuietly(id, "queued", result.error);
      // Revoked while it was being sent: it must not wait for the next message either.
      const revoked = this.revokeOnLanding.get(id);
      if (revoked !== undefined) await this.settleQuietly(id, "revoked", revoked);
      if (failed)
        await this.chatResult(
          failed,
          revoked !== undefined
            ? { state: "failed", reason: "revoked" }
            : chatDeliveryFailure({
                outcome: "failed",
                waiting: target.kind !== "route",
                error: result.error,
              }),
        );
      return "failed";
    } finally {
      this.sending.delete(id);
      this.revokeOnLanding.delete(id);
      this.earlyResults.delete(noticeDeliveryKey(key, target));
    }
  }

  private isIdempotent(channel: string, target: NoticeTarget): boolean {
    return target.kind === "route" || this.options.supportsIdempotentSend?.(channel) === true;
  }

  private async recoverClaim(record: NoticeRecord): Promise<void> {
    const ledger = this.options.ledger!;
    // The snapshot may be stale: a send of this process may have started or
    // settled it while earlier records were being recovered.
    const current = (await ledger.get(record.id))?.delivery;
    if (
      this.sending.has(record.id) ||
      current?.status !== "claimed" ||
      current.claimedAt !== record.delivery?.claimedAt
    )
      return;
    const channel = record.delivery?.channel;
    const body = record.body ?? "";
    const notice = noticeFromRecord(record);
    // The outbox is the only resender: a send it took is settled from its
    // state, never written again.
    const state = channel && body ? await this.outboxState(record) : undefined;
    if (state === "not-ready") {
      // The outbox is still starting: decide once it can answer (recheckOutbox).
      this.awaitingOutbox.add(record.id);
      return;
    }
    if (state !== undefined) {
      try {
        await ledger.settle(record.id, "enqueued");
      } catch (error) {
        this.log("pet.notice.recover_failed", { error: errorText(error) });
        return;
      }
      if (state !== "pending") {
        const current = await ledger.get(record.id);
        if (current) await this.settleFromOutbox(current, state.outcome, state.error, state.reason);
      }
      return;
    }
    if (channel && body && this.isIdempotent(channel, imTarget(notice.target, channel))) {
      try {
        const { key } = await ledger.claim(record.id, channel, body);
        const target = imTarget(notice.target, channel);
        const outcome = await this.sendIm(
          record.id,
          channel,
          key,
          target,
          body,
          payloadOf(notice, this.outboxExpiry(notice, target)),
        );
        if (outcome !== "accepted") this.showOutcome(notice, body, outcome);
      } catch (error) {
        this.log("pet.notice.resend_failed", { error: errorText(error) });
        this.showDesktop(notice, body);
      }
      return;
    }
    await this.settleQuietly(record.id, "unknown");
    this.showDesktop(notice, `可能已发送：${body || composeNoticeBody(notice.kind, notice.facts)}`);
  }

  private async outboxState(record: NoticeRecord): Promise<NoticeOutboxState | undefined> {
    try {
      return await this.options.outlets?.outboxState?.(this.deliveryKeyOf(record));
    } catch (error) {
      this.log("pet.notice.outbox_state_failed", { error: errorText(error) });
      return undefined;
    }
  }

  /**
   * After a restart: enqueued sends whose result came while this process was
   * down are settled from the outbox; one the outbox no longer knows (its
   * file was lost) may or may not have been delivered: unknown.
   */
  private async recoverEnqueued(): Promise<void> {
    const ledger = this.options.ledger!;
    if (!this.options.outlets?.outboxState) return;
    for (const record of await ledger.enqueued()) {
      const state = await this.outboxState(record);
      // Still starting: nothing is known yet, so nothing is lost either.
      if (state === "pending" || state === "not-ready") continue;
      if (state) await this.settleFromOutbox(record, state.outcome, state.error, state.reason);
      else await this.settleFromOutbox(record, "unknown", "outbox-lost");
    }
  }

  /**
   * The outbox can answer now (the control server finished starting): settle
   * what startup recovery had to leave, enqueued sends and young claims.
   */
  async recheckOutbox(): Promise<void> {
    const ledger = this.options.ledger;
    if (!ledger || this.disposed) return;
    if (this.recovered) await this.recovered;
    const waiting = [...this.awaitingOutbox];
    this.awaitingOutbox.clear();
    for (const id of waiting) {
      const record = await ledger.get(id);
      if (record?.delivery?.status === "claimed") await this.recoverClaim(record);
    }
    await this.recoverEnqueued();
  }

  private async settleQuietly(
    id: string,
    status: NoticeSettleStatus,
    error?: string,
  ): Promise<void> {
    try {
      await this.options.ledger?.settle(id, status, error);
    } catch (failure) {
      this.log("pet.notice.settle_failed", { status, error: errorText(failure) });
      return;
    }
    if (MEDIA_RELEASED.has(status)) await this.releaseMediaIfDone(id);
  }

  private showDesktop(notice: NoticeSubmission, body: string): void {
    if (this.disposed) return;
    try {
      this.options.outlets?.desktop(notice, body);
    } catch (error) {
      this.log("pet.notice.desktop_failed", { kind: notice.kind, error: errorText(error) });
    }
  }
}
