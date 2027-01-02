import { createHash } from "node:crypto";
import { USER_DECISION_TIMEOUT_MS } from "@cjhyy/code-shell-core/extension/host";
import type { PetLongTask } from "../index.js";
import type { NoticeAttention, NoticeChannel } from "../index.protocol.js";
import type { DeliveryPlanEntry } from "./pet-delivery-plan.js";
import type {
  DesktopPetProjectionEvent,
  DesktopPetProjectionSnapshot,
} from "./pet-state-aggregator.js";
import type { PetChatControlRequest, SessionRouteControlRequest } from "./host-contracts.js";
import {
  canReply,
  choices,
  decisionItem,
  entrySource,
  expiredNotice,
  questionBody,
  questionNotice,
  shortReplies,
  skippableEnvelope,
  type ExpirySource,
  type PromptMoment,
} from "./pet-im-decision-text.js";
import {
  describeActionItem,
  openNoticeItem,
  type NoticeActionRequest,
  type OpenNoticeItem,
} from "./pet-notice-actions.js";
import {
  AnsweredDecisions,
  unresolvedReply,
  type AnsweredDecision,
  type UnresolvedReply,
} from "./pet-im-reply-context.js";
import type { RecentLine, ReplyInterpretation, ReplyItem } from "./pet-notice-reply-interpreter.js";
import { KeyedTimers } from "./pet-notice-timers.js";
import { isPromptEnded, type NoticeDecisionPromptPatch } from "./pet-notice-ledger.js";
import type { RouteDecision } from "./pet-notice-policy.js";
import type {
  DecisionPromptRecord,
  NoticeActionRecord,
  NoticeDecisionPrompts,
  NoticeSubmitResult,
  NoticeTarget,
} from "./pet-notice-types.js";

type Decision = {
  approved: boolean;
  answer?: string;
  reason?: string;
  /** Mimi's own wording for the model; Core hears it as the reason, the log never keeps it. */
  explanation?: string;
  failure?: "timed_out";
};
/** The IM conversation a person answered from; the channel is named when known. */
export type ImDecisionVia = { kind: "im"; channel?: string };
interface Envelope {
  sessionId: string;
  requestId: string;
  connectionId?: string;
  generation?: number;
  expiresAt?: number;
  request: {
    toolName: string;
    description?: string;
    args: Record<string, unknown>;
    riskLevel?: "low" | "medium" | "high";
  };
}
/** Where one decision's prompt is routed, and so who may answer it. */
export interface ImDecisionDelivery {
  /** Notice rules that asked to hear about this Session blocking. */
  ruleIds: string[];
  attention: NoticeAttention;
  channel: NoticeChannel;
  /** A route is the conversation answers must come from; owner = the owner's direct chats. */
  target: NoticeTarget;
  /** Only the all-sessions system rule matched: prompt only while the owner is away. */
  requiresAway?: boolean;
  /** The owner started this task from that IM conversation: it is answered there. */
  reply: boolean;
}

/**
 * Where a pending decision in a Session is prompted, as the delivery plan
 * resolves it (`PetDeliveryResolver.planBlocked`): the IM conversation that
 * started the Session's active long task, else the Session's active
 * blocked-watching notice rules. Undefined keeps the decision on the desktop.
 */
export type ImDecisionDeliveryResolver = (
  sessionId: string,
  task: PetLongTask | undefined,
) => DeliveryPlanEntry | undefined | Promise<DeliveryPlanEntry | undefined>;

export interface ImDecision {
  code: string;
  createdAt: number;
  expiresAt?: number;
  /** The Session's title, for the notice's facts. */
  title?: string;
  /** The active long task that owns this Session, when there is one. */
  task?: PetLongTask;
  envelope: Envelope;
  delivery: ImDecisionDelivery;
}

function activeDecisionTask(tasks: readonly PetLongTask[], sessionId: string) {
  return tasks.find(
    (task) =>
      task.sessionId === sessionId && !["completed", "failed", "cancelled"].includes(task.status),
  );
}

/** Resolve each Session's live routing rules once per scan before joining its worker envelopes. */
export async function collectCurrentImDecisions(
  snapshot: DesktopPetProjectionSnapshot,
  tasks: readonly PetLongTask[],
  lines: readonly string[],
  deliveryFor: ImDecisionDeliveryResolver,
): Promise<ImDecision[]> {
  const entries = new Map<string, DeliveryPlanEntry | undefined>();
  for (const row of snapshot.pending) {
    if (row.status !== "pending" || entries.has(row.agentSessionId)) continue;
    entries.set(
      row.agentSessionId,
      await deliveryFor(row.agentSessionId, activeDecisionTask(tasks, row.agentSessionId)),
    );
  }
  return collectImDecisions(snapshot, tasks, lines, (sessionId) => entries.get(sessionId));
}

/** First-route reasons that mean "kept on the desktop only because the owner was there". */
const ESCALATING_REASONS: ReadonlySet<string> = new Set([
  "present-desktop",
  "requires-away-present",
]);
/** Not worth prompting over IM with less than this left before the deadline. */
const ESCALATION_MIN_LEFT_MS = 60_000;

/**
 * Join only live, user-visible worker requests to where they are answered.
 * Where that is comes from the delivery plan (`deliveryFor`), the same source
 * every other notice about the Session uses; a decision the plan has no entry
 * for stays desktop-only.
 */
export function collectImDecisions(
  snapshot: DesktopPetProjectionSnapshot,
  tasks: readonly PetLongTask[],
  lines: readonly string[],
  deliveryFor: (sessionId: string, task: PetLongTask | undefined) => DeliveryPlanEntry | undefined,
): ImDecision[] {
  const envelopes = new Map<string, Envelope>();
  for (const line of lines) {
    try {
      const frame = JSON.parse(line);
      const env = frame.params as Envelope;
      if (frame.method === "agent/approvalRequest" && env?.request?.args && env.requestId) {
        envelopes.set(`${env.sessionId}\0${env.requestId}`, env);
      }
    } catch {
      /* Ignore unrelated/malformed transport frames. */
    }
  }
  const result: ImDecision[] = [];
  for (const pending of snapshot.pending) {
    if (pending.status !== "pending") continue;
    const task = activeDecisionTask(tasks, pending.agentSessionId);
    const entry = deliveryFor(pending.agentSessionId, task);
    if (!entry) continue;
    const delivery: ImDecisionDelivery = {
      ruleIds: entry.ruleIds,
      attention: entry.attention,
      channel: entry.channel,
      target: entry.target,
      ...(entry.requiresAway ? { requiresAway: true } : {}),
      reply: entry.reply,
    };
    const envelope = envelopes.get(`${pending.agentSessionId}\0${pending.requestId}`);
    if (!envelope || envelope.generation !== pending.routeGeneration) continue;
    // Bind the code to this worker and request, never a mutable "current task".
    const code = createHash("sha256")
      .update(
        JSON.stringify([
          pending.workerGeneration,
          envelope.connectionId,
          envelope.generation,
          envelope.sessionId,
          envelope.requestId,
        ]),
      )
      .digest("hex")
      .slice(0, 12)
      .toUpperCase();
    const title = snapshot.sessions.find(
      (session) => session.agentSessionId === pending.agentSessionId,
    )?.title;
    result.push({
      code,
      createdAt: pending.createdAt,
      ...(title ? { title } : {}),
      delivery,
      ...(task ? { task } : {}),
      // A model question's live envelope owns its deadline: keeping it open
      // republishes the request without one, while observer metadata lags.
      expiresAt: skippableEnvelope(envelope)
        ? envelope.expiresAt
        : (envelope.expiresAt ?? pending.expiresAt),
      task,
      envelope,
    });
  }
  return result;
}

/** The channel a submitted notice went out on over IM, if it did. */
function imChannel(decision: RouteDecision | undefined): string | undefined {
  return decision && (decision.outlet === "im" || decision.outlet === "both")
    ? decision.im
    : undefined;
}

function decisionKey(sessionId: string, requestId: string): string {
  return `${sessionId}\0${requestId}`;
}

/**
 * A look over every decision even without an event, for events that were
 * missed (an envelope that arrived after its grace timer, a long task that
 * changed where a prompt goes). Everything time-critical has its own trigger.
 */
const SAFETY_SWEEP_MS = 60_000;
/**
 * A decision past its grace whose first prompt has no record yet (the ledger
 * write failed) is tried again this soon, doubling per failed try up to the cap.
 */
const UNRECORDED_RETRY_MS = 3_000;
const UNRECORDED_RETRY_MAX_MS = 60_000;

export interface PetImDecisionsOptions {
  read: () => ImDecision[] | Promise<ImDecision[]>;
  /**
   * Right after a `read`: the decisions it could not see (their source failed
   * to read), or undefined when it saw everything. Missing from that read
   * does not mean ended for them.
   */
  unreadDecisions?: (
    items?: ImDecision[],
  ) => ((sessionId: string, requestId: string) => boolean) | undefined;
  /** `via`: the person's IM conversation that answered; absent for this module's own deadline. */
  approve: (entry: ImDecision, decision: Decision, via?: ImDecisionVia) => Promise<void>;
  /** Drop a model question's auto-resolve deadline (回答 码 等待). */
  keepWaiting?: (entry: ImDecision) => Promise<void>;
  /**
   * The notice router: it decides whether a prompt goes to IM at all
   * (presence, the all-sessions rule's "only while away", P0 caps) and where,
   * and its ledger record of the first prompt holds the prompt's lifecycle.
   */
  router: NoticeDecisionPrompts;
  /** A direct chat that belongs to the owner, for owner-targeted prompts. */
  isOwnerConversation?: (origin: {
    channel: string;
    target: string;
    senderId?: string;
  }) => boolean | Promise<boolean>;
  /** The owner target on this channel is a confirmed private chat. */
  ownerChannelIsDirect?: (channel: string) => boolean | Promise<boolean>;
  /** The owner left the computer: a prompt kept on the desktop may now go to IM. */
  isAway?: () => boolean;
  /** The projection's status of a decision ("expired" = Core's deadline fired). */
  decisionStatus?: (sessionId: string, requestId: string) => string | undefined;
  /**
   * The projection reflects a live worker now. A failed snapshot reads as
   * "disconnected" and empties the pending list while the worker may well be
   * alive, so a decision missing from such a snapshot has not ended.
   */
  projectionLive?: () => boolean;
  /** The worker is really gone (reclaimed, or no live worker): its requests are cancelled. */
  workerGone?: () => boolean;
  /**
   * A desktop external runtime's request (Codex / Claude Code in Main), not the
   * worker's: the worker's liveness says nothing about it (`decisionStatus`
   * answers for it alone), and the runtime denies it at its deadline, so it can
   * be neither skipped nor kept waiting.
   */
  isExternal?: (sessionId: string, requestId: string) => boolean;
  /** Pending-decision projection events: a decision appeared or ended, the worker reset. */
  projection?: { subscribe(listener: (event: DesktopPetProjectionEvent) => void): () => void };
  /** Other moments worth a look now (a rule started watching a blocked Session). */
  nudges?: ReadonlyArray<(listener: () => void) => () => void>;
  /** Presence flips; subscribed only while a prompt waits for the owner to leave. */
  onAwayChange?: (listener: () => void) => () => void;
  onError: (error: unknown) => void;
  now?: () => number;
  graceMs?: number;
  timeoutMs?: number;
  setTimeout?: (callback: () => void, delay: number) => unknown;
  clearTimeout?: (timer: unknown) => void;
  /** The safety sweep's period (default 60 s); 0 turns it off. */
  sweepMs?: number;
  /**
   * Reads an owner's reply against the items open in its conversation (the
   * reply model chain, pet-notice-reply-interpreter.ts). Undefined result: no
   * model could read it. Without it no reply is ever interpreted.
   */
  interpret?: (
    message: string,
    items: ReplyItem[],
    options: { bound: boolean; recent?: readonly RecentLine[] },
  ) => Promise<ReplyInterpretation | undefined>;
  /** The last lines of Mimi's chat, oldest first, for what a short reply refers to. */
  recent?: () => Promise<readonly RecentLine[]>;
  /** Notice items (goal pauses, failures, results to open): listed per channel, executed for Mimi. */
  actions?: {
    items(channel: string): NoticeActionRecord[] | Promise<NoticeActionRecord[]>;
    execute(request: NoticeActionRequest): Promise<string>;
  };
}

type ReplyOrigin = Pick<
  NonNullable<PetChatControlRequest["origin"]>,
  "channel" | "target" | "senderId" | "isDirectMessage"
>;

/** A conversation by address; the sender is known only for an inbound message. */
type NoticeChat = Omit<ReplyOrigin, "senderId"> & Partial<Pick<ReplyOrigin, "senderId">>;

/** One open item as the reply model sees it, with what executes it. */
type OpenItem =
  | { source: "decision"; code: string; entry: ImDecision; model: ReplyItem }
  | { source: "notice"; code: string; target: NoticeTarget; model: ReplyItem }
  | { source: "ended"; code: string; target: NoticeTarget; model: ReplyItem };

type DraftItem<T> = T extends OpenItem
  ? Omit<T, "model"> & { model: Omit<ReplyItem, "ordinal" | "ref"> }
  : never;

/** The exact step an approval allows, repeated back before a high-risk yes. */
function exactRequest(request: Envelope["request"]): string {
  const command = request.args.command;
  const text =
    typeof command === "string" && command.trim()
      ? `${request.toolName} \`${command.trim()}\``
      : `${request.toolName} ${JSON.stringify(request.args)}`;
  return text.length > 500 ? `${text.slice(0, 499)}…` : text;
}

/** A bound chat only (Mimi takes it anywhere else): no model could read the reply. */
const NOT_UNDERSTOOD = "现在没法理解这条回复，请在桌面上处理。";

/**
 * Deterministic IM reply handling; no model may infer or manufacture consent.
 *
 * This is the only source of IM prompts for pending decisions: after a grace
 * period each prompt (with its reply code) is submitted to the notice router,
 * which decides whether it goes to IM at all and where. A prompt the router
 * kept on the desktop is never sent; its code is never shown, so it cannot be
 * answered from IM.
 *
 * Where a prompt stands lives on its ledger record (`NoticeDecisionPrompt`),
 * so a restart picks up from there. This class only turns pending decisions
 * into submissions, parses IM replies into decisions, and applies answers.
 * It looks again when something can change the answer: a pending-decision
 * projection event, a nudge (a rule now watches the Session), the owner
 * leaving, or a prompt's own timer (its grace end, then its deadline).
 */
export class PetImDecisions {
  private started = false;
  private running?: Promise<void>;
  private rescan = false;
  /** Codes being answered or auto-denied right now (one submission each). */
  private readonly answering = new Set<string>();
  /** High-risk approvals the owner was asked to confirm plainly (still open). */
  private readonly confirming = new Set<string>();
  private readonly answered = new AnsweredDecisions();
  /** Failed first-prompt tries per code while its record could not be written. */
  private readonly unrecordedTries = new Map<string, number>();
  /** One timer per decision: its grace end, then its deadline. */
  private readonly wakes: KeyedTimers;
  private readonly unsubscribe: Array<() => void> = [];
  private unsubscribeAway?: () => void;
  private sweep?: ReturnType<typeof setInterval>;

  constructor(private readonly options: PetImDecisionsOptions) {
    this.wakes = new KeyedTimers(
      () => void this.scan(),
      () => this.now(),
      options,
    );
  }

  private get router(): NoticeDecisionPrompts {
    return this.options.router;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const projection = this.options.projection;
    if (projection) this.unsubscribe.push(projection.subscribe((event) => this.observe(event)));
    for (const nudge of this.options.nudges ?? [])
      this.unsubscribe.push(nudge(() => this.scanNow()));
    const sweepMs = this.options.sweepMs ?? SAFETY_SWEEP_MS;
    if (sweepMs > 0) {
      this.sweep = setInterval(() => void this.scan(), sweepMs);
      this.sweep.unref?.();
    }
    void this.scan();
  }

  stop(): void {
    this.started = false;
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    this.unsubscribeAway?.();
    this.unsubscribeAway = undefined;
    if (this.sweep) clearInterval(this.sweep);
    this.sweep = undefined;
    this.wakes.clearAll();
  }

  /** Something may have changed: look now instead of at the next timer. */
  scanNow(): void {
    if (!this.started) return;
    void this.scan();
  }

  private observe(event: DesktopPetProjectionEvent): void {
    switch (event.kind) {
      case "pending-upsert":
        // Its grace end, even if its envelope (and so its prompt) is not readable yet.
        if (event.pending.status === "pending" && this.started)
          this.wakes.set(
            decisionKey(event.pending.agentSessionId, event.pending.requestId),
            event.pending.createdAt + this.graceMs(),
          );
        else this.wakes.clear(decisionKey(event.pending.agentSessionId, event.pending.requestId));
        break;
      case "pending-remove":
        this.wakes.clear(decisionKey(event.sessionId, event.requestId));
        break;
      case "reset":
      case "worker-state":
        break;
      default:
        return;
    }
    this.scanNow();
  }

  private moment(entry: ImDecision): PromptMoment {
    return {
      end: this.expiresAt(entry),
      now: this.now(),
      answerable: this.canReply(entry.delivery.target),
    };
  }
  private canReply(target: NoticeTarget): boolean {
    return canReply(target, this.options.isOwnerConversation !== undefined);
  }
  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
  private graceMs(): number {
    return this.options.graceMs ?? 15_000;
  }
  private expired(entry: ImDecision): boolean {
    return this.now() >= this.expiresAt(entry);
  }
  private expiresAt(entry: ImDecision): number {
    if (Number.isFinite(entry.expiresAt)) return entry.expiresAt!;
    // A model question without a deadline waits until it is answered.
    if (skippableEnvelope(entry.envelope)) return Number.POSITIVE_INFINITY;
    return entry.createdAt + (this.options.timeoutMs ?? USER_DECISION_TIMEOUT_MS);
  }
  private async sameOrigin(target: NoticeTarget, origin: NoticeChat | undefined): Promise<boolean> {
    if (!origin || origin.isDirectMessage !== true || !this.canReply(target)) return false;
    if (target.kind === "owner") {
      return (
        (await this.options.isOwnerConversation?.({
          channel: origin.channel,
          target: origin.target,
          ...(origin.senderId !== undefined ? { senderId: origin.senderId } : {}),
        })) === true
      );
    }
    return (
      origin.channel === target.route.channel &&
      origin.target === target.route.target &&
      origin.senderId === target.route.senderId
    );
  }
  /**
   * A copy accepted on this channel reached a conversation that may answer.
   * An owner target that is not a confirmed private chat got the generic
   * text: nothing there is answerable.
   */
  private async answerableOn(target: NoticeTarget, channel: string): Promise<boolean> {
    return target.kind !== "owner" || (await this.options.ownerChannelIsDirect?.(channel)) === true;
  }

  /** Look over every decision; a call during a look runs one more afterwards. */
  scan(): Promise<void> {
    if (this.running) {
      this.rescan = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.rescan = false;
          await this.scanOnce();
        } while (this.rescan);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  private async scanOnce(): Promise<void> {
    try {
      await this.router.decisionsLoaded();
      const entries = await this.options.read();
      const unread = this.options.unreadDecisions?.(entries);
      const live = new Set(entries.map((entry) => entry.code));
      // Ended prompts matter only while their expiry notice is still owed.
      const open = (prompt: DecisionPromptRecord["prompt"]) =>
        !isPromptEnded(prompt.phase) || prompt.expiryNotice?.sent === false;
      for (const record of await this.router.decisionRecords(open)) {
        if (this.answering.has(record.code)) continue;
        try {
          const owed = record.prompt.expiryNotice;
          if (isPromptEnded(record.prompt.phase)) {
            // An expiry notice the router did not take yet (a failure, a restart).
            if (owed && !owed.sent) await this.sendExpiryNotice(record, owed.channel, true);
          } else if (
            !live.has(record.code) &&
            unread?.(record.sessionId, record.requestId) !== true
          )
            await this.endVanished(record);
        } catch (error) {
          this.options.onError(error);
        }
      }
      let awaitingAway = false;
      for (const entry of entries) {
        if (this.answering.has(entry.code)) continue;
        try {
          if (this.expired(entry)) {
            await this.expire(entry);
            continue;
          }
          let record = await this.router.decisionRecord(entry.code);
          if (record) record = await this.catchUp(entry, record);
          else {
            if (this.now() - entry.createdAt < this.graceMs()) continue;
            await this.promptFirst(entry);
            record = await this.router.decisionRecord(entry.code);
            if (!record) continue;
          }
          if (!this.escalates(entry, record)) continue;
          if (this.options.isAway?.() === true) await this.escalate(entry);
          else awaitingAway = true;
        } catch (error) {
          this.options.onError(error);
        }
      }
      await this.reschedule(entries);
      this.watchAway(awaitingAway);
    } catch (error) {
      this.options.onError(error);
    }
  }

  private keys(entry: ImDecision): { first: string; away: string } {
    const { sessionId, requestId } = entry.envelope;
    return { first: `${sessionId}:${requestId}`, away: `${sessionId}:${requestId}:away` };
  }

  /** The first prompt: its record starts the lifecycle. */
  private async promptFirst(entry: ImDecision): Promise<void> {
    const end = this.expiresAt(entry);
    const prompt = {
      code: entry.code,
      ...(Number.isFinite(end) ? { deadline: end } : {}),
      ...(skippableEnvelope(entry.envelope) ? { skippable: true as const } : {}),
      replies: shortReplies(entry),
    };
    const { first } = this.keys(entry);
    // Prompted by a build that kept the lifecycle in memory: continue from its record.
    const adopted = await this.router.adoptDecision(
      entry.envelope.sessionId,
      entry.envelope.requestId,
      first,
      prompt,
    );
    if (adopted) {
      await this.catchUp(entry, adopted);
      return;
    }
    const result = await this.router.submitWithOutcome({
      ...questionNotice(entry, first, this.moment(entry)),
      prompt,
    });
    if (!result) return;
    await this.noteSent(entry, result, {});
  }

  /** The one "owner left" re-submission of a prompt that was kept on the desktop. */
  private async escalate(entry: ImDecision): Promise<void> {
    const result = await this.router.submitWithOutcome(
      questionNotice(entry, this.keys(entry).away, this.moment(entry)),
    );
    if (!result) return;
    await this.noteSent(entry, result, { phase: "escalated", escalatedAt: this.now() });
  }

  /** Persist what a submission did: answerable over IM now, or just `patch`. */
  private async noteSent(
    entry: ImDecision,
    result: NoticeSubmitResult,
    patch: NoticeDecisionPromptPatch,
  ): Promise<void> {
    const channel = imChannel(result.decision);
    if (
      channel !== undefined &&
      result.sent === "accepted" &&
      (await this.answerableOn(entry.delivery.target, channel))
    ) {
      await this.router.updateDecision(entry.code, {
        ...patch,
        phase: "im",
        channel,
        imAt: this.now(),
      });
    } else if (patch.phase !== undefined) await this.router.updateDecision(entry.code, patch);
  }

  /**
   * A copy the router queued (IM was down) or that was sent around a restart
   * may have reached the conversation since: the record catches up.
   */
  private async catchUp(
    entry: ImDecision,
    record: DecisionPromptRecord,
  ): Promise<DecisionPromptRecord> {
    if (record.prompt.phase !== "desktop" && record.prompt.phase !== "escalated") return record;
    for (const copy of record.copies) {
      // Enqueued: the gateway outbox has it and delivers it, like an accepted send.
      if ((copy.status !== "accepted" && copy.status !== "enqueued") || copy.channel === undefined)
        continue;
      if (!(await this.answerableOn(entry.delivery.target, copy.channel))) continue;
      const patch = { phase: "im" as const, channel: copy.channel, imAt: this.now() };
      return (
        (await this.router.updateDecision(entry.code, patch)) ?? {
          ...record,
          prompt: { ...record.prompt, ...patch },
        }
      );
    }
    return record;
  }

  /**
   * Only a prompt held back because the owner was at the computer escalates;
   * a desktop-only rule, a mute, an unbound channel or the P0 cap never does,
   * and neither does a decision with under a minute left.
   */
  private escalates(entry: ImDecision, record: DecisionPromptRecord): boolean {
    return (
      record.prompt.phase === "desktop" &&
      ESCALATING_REASONS.has(record.decision?.reason ?? "") &&
      this.expiresAt(entry) - this.now() >= ESCALATION_MIN_LEFT_MS
    );
  }

  /** This module's deadline backstop for a decision put to an IM conversation. */
  private async expire(entry: ImDecision): Promise<void> {
    // Core applies a model question's timeout (recommended option or skip).
    if (skippableEnvelope(entry.envelope)) return;
    const found = await this.router.decisionRecord(entry.code);
    const record = found ? await this.catchUp(entry, found) : undefined;
    // Answered here already; the projection has not caught up yet.
    if (record && isPromptEnded(record.prompt.phase)) return;
    // Core enforces the same deadline itself; this backstop (and its notice)
    // is only for decisions that were put to an IM conversation.
    const channel =
      (record?.prompt.phase === "im" ? record.prompt.channel : undefined) ??
      (entry.delivery.reply && entry.delivery.target.kind === "route"
        ? entry.delivery.target.route.channel
        : undefined);
    if (channel === undefined || this.answering.has(entry.code)) return;
    this.answering.add(entry.code);
    try {
      // Re-read immediately before submitting; cancellation/restart wins.
      if (!(await this.options.read()).some((item) => item.code === entry.code)) return;
      await this.options.approve(entry, {
        approved: false,
        failure: "timed_out",
        reason:
          "IM confirmation timed out without an answer. No permission was granted. Skip the blocked operation and report the limitation; do not retry it or assume consent.",
      });
      if (!record) {
        // No record to owe the notice on (the prompt was never recorded): one attempt.
        await this.sendExpiryNotice(entrySource(entry), channel, false);
        return;
      }
      await this.router.updateDecision(entry.code, {
        phase: "expired",
        endedAt: this.now(),
        expiryNotice: { channel, sent: false },
      });
      await this.sendExpiryNotice(entrySource(entry), channel, true);
    } catch (error) {
      this.options.onError(error);
    } finally {
      this.answering.delete(entry.code);
    }
  }

  /**
   * The decision is no longer pending: it was answered elsewhere, cancelled,
   * or Core's own deadline fired before this module's did. A prompt that
   * reached IM and timed out still tells its conversation.
   */
  private async endVanished(record: DecisionPromptRecord): Promise<void> {
    const external = this.options.isExternal?.(record.sessionId, record.requestId) === true;
    if (!external && this.options.projectionLive?.() === false) {
      // A worker that missed one heartbeat: nothing is known to have ended.
      if (this.options.workerGone?.() !== true) return;
      // The worker is gone, and its requests with it: no answer, no timeout.
      await this.router.updateDecision(record.code, { phase: "revoked", endedAt: this.now() });
      return;
    }
    const status = this.options.decisionStatus?.(record.sessionId, record.requestId);
    // Still open, just not prompted from here right now.
    if (status === "pending") return;
    const deadline = record.prompt.deadline ?? Number.POSITIVE_INFINITY;
    // An external prompt the router no longer knows (Main restarted, and the
    // runtime cancelled it on the way down) did not time out: it just ended.
    const timedOut =
      status === "expired" || (!external && status === undefined && this.now() >= deadline);
    const channel = record.prompt.phase === "im" ? record.prompt.channel : undefined;
    const notify = timedOut && channel !== undefined && record.prompt.skippable !== true;
    await this.router.updateDecision(record.code, {
      phase: timedOut ? "expired" : status === "resolved" ? "answered" : "revoked",
      endedAt: this.now(),
      ...(notify ? { expiryNotice: { channel, sent: false } } : {}),
    });
    if (notify) await this.sendExpiryNotice(record, channel, true);
  }

  private async sendExpiryNotice(
    source: ExpirySource,
    channel: string,
    recorded: boolean,
  ): Promise<void> {
    await this.router.submitWithOutcome(expiredNotice(source, channel));
    if (recorded)
      await this.router.updateDecision(source.code, { expiryNotice: { channel, sent: true } });
  }

  /** Each decision's next moment: the end of its grace, then its deadline. */
  private async reschedule(entries: readonly ImDecision[]): Promise<void> {
    const now = this.now();
    const codes = new Set(entries.map((entry) => entry.code));
    for (const code of this.unrecordedTries.keys())
      if (!codes.has(code)) this.unrecordedTries.delete(code);
    const activeRows = entries.length ? await this.router.decisionRecords() : [];
    const byCode = new Map(activeRows.map((row) => [row.code, row]));
    for (const entry of entries) {
      const record = byCode.get(entry.code);
      if (record) this.unrecordedTries.delete(entry.code);
      const end = this.expiresAt(entry);
      const graceEnd = entry.createdAt + this.graceMs();
      const due = !record
        ? // Past its grace with no record: the submission failed; try again, backing off.
          graceEnd > now
          ? graceEnd
          : now + this.unrecordedRetryDelay(entry.code)
        : !isPromptEnded(record.prompt.phase) && Number.isFinite(end)
          ? end
          : undefined;
      const key = decisionKey(entry.envelope.sessionId, entry.envelope.requestId);
      if (this.started && due !== undefined && due > now) this.wakes.set(key, due);
    }
  }

  /** 3 s, 6 s, 12 s, … up to 60 s for one code whose record keeps failing. */
  private unrecordedRetryDelay(code: string): number {
    const tries = this.unrecordedTries.get(code) ?? 0;
    this.unrecordedTries.set(code, tries + 1);
    return Math.min(UNRECORDED_RETRY_MS * 2 ** Math.min(tries, 10), UNRECORDED_RETRY_MAX_MS);
  }

  /** Listen for the owner leaving only while some prompt waits for that. */
  private watchAway(wanted: boolean): void {
    if (wanted && !this.unsubscribeAway && this.started && this.options.onAwayChange) {
      this.unsubscribeAway = this.options.onAwayChange(() => this.scanNow());
      // The owner may have left between this look and the subscription.
      if (this.options.isAway?.() === true) this.scanNow();
    } else if (!wanted && this.unsubscribeAway) {
      this.unsubscribeAway();
      this.unsubscribeAway = undefined;
    }
  }

  /** The gateway probes bound Sessions before it reaches the Pet chat endpoint. */
  async replyToSession(
    request: SessionRouteControlRequest,
  ): Promise<{ kind: "status"; text: string } | undefined> {
    // A bound conversation talks to its Session, not to Mimi: no handoff from here.
    const text = await this.reply({ message: request.text, origin: request, handoff: false });
    return typeof text === "string" ? { kind: "status", text } : undefined;
  }

  /**
   * The decision prompts waiting in the conversation `origin` is, numbered by
   * their slot; none when none waits. With them, for telling a reply apart
   * only: the notices open there and the prompts that ended lately.
   */
  private async openItems(
    entries: readonly ImDecision[],
    origin: ReplyOrigin | undefined,
  ): Promise<{ items: OpenItem[]; expired: boolean }> {
    if (!origin || origin.isDirectMessage !== true) return { items: [], expired: false };
    const items: Array<DraftItem<OpenItem>> = [];
    const ordinals: Array<number | undefined> = [];
    let expired = false;
    for (const entry of entries) {
      if (!(await this.sameOrigin(entry.delivery.target, origin))) continue;
      const found = await this.router.decisionRecord(entry.code);
      const record = found ? await this.catchUp(entry, found) : undefined;
      const delivered =
        entry.delivery.target.kind === "route"
          ? record !== undefined && (record.prompt.phase === "im" || entry.delivery.reply)
          : record?.prompt.phase === "im" && record.prompt.channel === origin.channel;
      if (!delivered) continue;
      // Past its deadline: the timeout backstop answers it, nobody else.
      if (this.expired(entry)) {
        expired = true;
        continue;
      }
      items.push({
        source: "decision",
        code: entry.code,
        entry,
        model: decisionItem(entry, this.itemOptions(entry)),
      });
      const slot = record?.prompt.slot;
      ordinals.push(slot?.channel === origin.channel ? slot.ordinal : undefined);
    }
    // No approval or question waits here: no model is asked, Mimi takes the message.
    if (items.length === 0) return { items: [], expired };
    for (const record of (await this.options.actions?.items(origin.channel)) ?? []) {
      const about = describeActionItem(record);
      if (!about || !(await this.sameOrigin(record.target, origin))) continue;
      items.push({
        source: "notice",
        code: record.actions.code,
        target: record.target,
        model: { kind: "notice", ...about, actions: [] },
      });
      ordinals.push(record.actions.slot?.ordinal);
    }
    // A late answer to a prompt that ended is never taken for another one.
    const live = new Set(items.map((item) => item.code));
    for (const record of await this.recentlyEnded(origin)) {
      if (live.has(record.code)) continue;
      items.push({
        source: "ended",
        target: record.target,
        code: record.code,
        model: {
          kind: "ended",
          ...(record.title ? { title: record.title } : {}),
          text: "已经结束（已回答、超时或取消），不能再处理",
          actions: [],
        },
      });
      const slot = record.prompt.slot;
      ordinals.push(slot?.channel === origin.channel ? slot.ordinal : undefined);
    }
    // An item without a slot (prompted by an older build) takes the next free number.
    const taken = new Set(ordinals.filter((value): value is number => value !== undefined));
    let next = 1;
    const numbered = items.map((item, index) => {
      let ordinal = ordinals[index];
      if (
        ordinal === undefined ||
        items.some((other, at) => at < index && ordinals[at] === ordinal)
      ) {
        while (taken.has(next)) next += 1;
        ordinal = next;
        taken.add(next);
      }
      const confirming = this.confirming.has(item.code);
      return {
        ...item,
        model: {
          ...item.model,
          ordinal,
          ref: item.code,
          ...(confirming ? { awaitingConfirmation: true } : {}),
        },
      } as OpenItem;
    });
    return { items: numbered, expired };
  }

  /** Prompts that reached this conversation and ended within the last 10 minutes. */
  private async recentlyEnded(origin: ReplyOrigin): Promise<DecisionPromptRecord[]> {
    const now = this.now();
    const records = await this.router.decisionRecords(
      (prompt) =>
        isPromptEnded(prompt.phase) &&
        prompt.channel === origin.channel &&
        now - (prompt.endedAt ?? 0) <= USER_DECISION_TIMEOUT_MS,
    );
    const allowed = await Promise.all(
      records.map((record) => this.sameOrigin(record.target, origin)),
    );
    return records.filter((_record, index) => allowed[index]);
  }

  private itemOptions(entry: ImDecision): { wait: boolean; skip: boolean } {
    const { sessionId, requestId } = entry.envelope;
    const external = this.options.isExternal?.(sessionId, requestId) === true;
    const skippable = skippableEnvelope(entry.envelope) && !external;
    return {
      skip: skippable,
      wait:
        skippable &&
        this.options.keepWaiting !== undefined &&
        Number.isFinite(this.expiresAt(entry)),
    };
  }

  /**
   * What was answered in this private chat lately (an answer is only taken from
   * the chat its prompt reached), and, in the owner's own, the open notice items.
   */
  async noticeState(origin: NoticeChat): Promise<{
    open: OpenNoticeItem[];
    answered: AnsweredDecision[];
  }> {
    if (origin.isDirectMessage !== true) return { open: [], answered: [] };
    const answered = this.answered.recent(origin, this.now());
    if (!(await this.sameOrigin({ kind: "owner" }, origin))) return { open: [], answered };
    const open: OpenNoticeItem[] = [];
    for (const record of (await this.options.actions?.items(origin.channel)) ?? []) {
      const { target } = record;
      // The owner's own chat (checked above): a route is one started from it.
      const here =
        target.kind === "owner" ||
        (target.route.channel === origin.channel && target.route.target === origin.target);
      const item = here ? openNoticeItem(record) : undefined;
      if (item) open.push(item);
    }
    return { open, answered };
  }

  /** Run what Mimi's NoticeAction tool asked for on an open notice item; what really happened. */
  async actOnNotice(request: NoticeActionRequest): Promise<string> {
    if (!this.options.actions) throw new Error("notice actions are unavailable");
    return this.options.actions.execute(request);
  }

  /**
   * An owner's IM message while an approval or a question waits in its
   * conversation: a model reads whether it plainly answers one. A string is
   * the host's own reply to an answer it took. Undefined, or an
   * UnresolvedReply (the message was meant as an answer but nothing was done,
   * and why), goes to Mimi: the model never speaks to the owner. When nothing
   * waits no model is asked.
   */
  async reply(request: {
    message: string;
    origin?: ReplyOrigin;
    /** False where no Mimi turn can follow (a conversation bound to a Session). */
    handoff?: boolean;
  }): Promise<string | UnresolvedReply | undefined> {
    const message = request.message.trim();
    if (!message) return undefined;
    await this.router.decisionsLoaded();
    const { items, expired } = await this.openItems(await this.options.read(), request.origin);
    // A reply to a prompt past its deadline: the timeout backstop runs now.
    if (expired) await this.scan();
    if (items.length === 0) return undefined;
    // A chat bound to a Session answers within the gateway's route timeout,
    // and what is said there is not Mimi's chat.
    const bound = request.handoff === false;
    const recent = bound ? undefined : await this.options.recent?.().catch(() => undefined);
    const reading = await this.options.interpret?.(
      message,
      items.map((item) => item.model),
      { bound, ...(recent?.length ? { recent } : {}) },
    );
    const hasOwnerItem = items.some(
      (item) =>
        (item.source === "decision" ? item.entry.delivery.target : item.target).kind === "owner",
    );
    if (hasOwnerItem && !(await this.sameOrigin({ kind: "owner" }, request.origin)))
      return "当前会话的主人授权已结束，没有采用这条回复。";
    const unresolved = (reason: string, item?: ReplyItem) =>
      bound ? reason : unresolvedReply(message, reason, item);
    if (!reading) return bound ? NOT_UNDERSTOOD : unresolved("没能判断这句话是不是在答复它");
    if (reading.kind === "unrelated") return undefined;
    const item = items.find((entry) => entry.model.ordinal === reading.item);
    if (item?.source !== "decision") return undefined;
    const outcome = await this.resolveDecision(item.entry, reading, request.origin, bound);
    if (typeof outcome === "string") return outcome;
    return unresolved(outcome.notDone, item.model);
  }

  private async resolveDecision(
    offered: ImDecision,
    reading: Extract<ReplyInterpretation, { kind: "resolve" }>,
    origin: ReplyOrigin | undefined,
    bound: boolean,
  ): Promise<string | { notDone: string }> {
    const { code } = offered;
    // The model took a while: the decision may have been answered or ended meanwhile.
    const prompted = await this.router.decisionRecord(code);
    const entry = (await this.options.read()).find((item) => item.code === code);
    if (
      !entry ||
      !(await this.sameOrigin(entry.delivery.target, origin)) ||
      (prompted && isPromptEnded(prompted.prompt.phase))
    )
      return { notDone: "这件事已经结束了，没有采用这条回答。" };
    if (this.answering.has(code)) return "这件事正在处理，请稍等。";
    if (this.expired(entry)) {
      await this.scan();
      return { notDone: "这个确认已经超时，没有采用这条回答。" };
    }
    const request = entry.envelope.request;
    const asked = request.toolName === "__ask_user__";
    const skippable = skippableEnvelope(entry.envelope);
    let decision: Decision;
    switch (reading.action) {
      case "approve": {
        // Only a plain yes approves; a high-risk step always takes a second,
        // explicit yes after the exact command was repeated back.
        const high = request.riskLevel === "high";
        // "嗯" is not a yes: Mimi, who sees the conversation, asks if she needs to.
        if (!reading.explicit && !bound) return { notDone: "主人没有明确同意，没有批准" };
        if (!reading.explicit || (high && !this.confirming.has(code))) {
          this.confirming.add(code);
          return high
            ? `这一步风险较高，要执行的是：${exactRequest(request)}\n确定只允许这一次吗？再明确回我一声就执行。`
            : `要只允许这一次吗（${request.toolName}）？明确回我一声就执行。`;
        }
        decision = { approved: true };
        break;
      }
      case "deny":
      case "skip":
        // No reason on a model question: Core reports a skip and the model continues.
        // The owner gave no reason either way; the model hears Mimi's explanation.
        decision = skippable
          ? { approved: false }
          : { approved: false, explanation: "User declined via the originating IM conversation" };
        break;
      case "wait":
        if (!Number.isFinite(this.expiresAt(entry))) return "它已经在一直等你的回答了。";
        try {
          await this.options.keepWaiting!(entry);
          return "好的，它会一直等你回答，想好了再回我。";
        } catch (error) {
          this.options.onError(error);
          return { notDone: "没能改为一直等待，可能已在其他端处理。请查看任务状态。" };
        }
      case "answer": {
        if (!questionBody(entry))
          return { notDone: "内容较长，请在桌面 Session 查看后处理；不想要也可以直接说。" };
        const labels = choices(entry);
        const answer = reading.choices?.join(", ") ?? reading.answer;
        if (!answer) return { notDone: "想怎么回答它？直接回我答案就行。" };
        if (!reading.choices && labels.length > 0 && request.args.optionsOnly === true)
          return { notDone: "这个问题只能从选项里选，想选哪一个？" };
        decision = { approved: true, answer };
        break;
      }
      default:
        return { notDone: "这件事不能这样处理，没有执行。" };
    }
    this.confirming.delete(code);
    this.answering.add(code);
    try {
      await this.options.approve(entry, decision, { kind: "im", channel: origin?.channel });
      const record = await this.router.decisionRecord(code);
      if (record && !isPromptEnded(record.prompt.phase))
        await this.router.updateDecision(code, { phase: "answered", endedAt: this.now() });
      this.answered.add(origin, {
        ...(entry.title ? { title: entry.title } : {}),
        asked: questionBody(entry) ?? request.toolName,
        answer: decision.answer ?? (decision.approved ? "允许这一次" : asked ? "跳过" : "拒绝"),
        at: this.now(),
      });
      if (asked)
        return decision.approved ? "已处理，回答已交给原任务。" : "已处理，已跳过这个问题。";
      return decision.approved
        ? `已处理：已允许这一次（${request.toolName}），会话继续了。`
        : "已处理：已拒绝，本次操作未授权。";
    } catch (error) {
      this.options.onError(error);
      return { notDone: "没能提交，可能已在其他端处理。请查看任务状态后重试。" };
    } finally {
      this.answering.delete(code);
    }
  }
}

type WorkerRequest = (
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  options: { meta: { origin: "host"; producer: string } },
) => Promise<{ ok: true; result: unknown } | { ok: false; message: string; code?: number }>;

/** The Host's log of people's decisions, and the wording rule it shares with delivery. */
export interface ImDecisionLog {
  /** The decision as the kernel receives it: `explanation` travels as the reason. */
  delivered(decision: Decision): Omit<Decision, "explanation">;
  /** Keep a person's accepted answer. A record that fails is only reported, never thrown. */
  record(answer: {
    via: ImDecisionVia;
    decision: Decision;
    request: Envelope["request"];
    sessionId: string;
    requestId: string;
  }): void;
}

/** Worker-side effects of an IM decision, kept out of the composition root. */
export function imDecisionWorkerActions(
  requestWorker: WorkerRequest,
  broadcastResolved: (params: {
    sessionId: string;
    requestId: string;
    connectionId?: string;
    generation?: number;
    approved: boolean;
    answer?: string;
  }) => void,
  log: ImDecisionLog,
): Pick<PetImDecisionsOptions, "approve" | "keepWaiting"> {
  const send = async (method: string, params: Record<string, unknown>, producer: string) => {
    const outcome = await requestWorker(method, params, 15_000, {
      meta: { origin: "host", producer },
    });
    if (!outcome.ok) throw new Error(outcome.message);
  };
  return {
    approve: async (entry, decision, via) => {
      const { request, expiresAt: _expiresAt, ...route } = entry.envelope;
      await send(
        "agent/approve",
        { ...route, decision: log.delivered(decision), decidedOn: via ? "im" : "host" },
        "pet-im-decision",
      );
      // Only a person's answer is kept, and only once the worker accepted it.
      if (via)
        log.record({
          via,
          decision,
          request,
          sessionId: route.sessionId,
          requestId: route.requestId,
        });
      broadcastResolved({ ...route, approved: decision.approved, answer: decision.answer });
    },
    keepWaiting: async (entry) => {
      const { request: _request, expiresAt: _expiresAt, ...route } = entry.envelope;
      await send("agent/approvalKeepWaiting", route, "pet-im-keep-waiting");
    },
  };
}
