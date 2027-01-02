import { nanoid } from "nanoid";
import type { SessionMessageRouter, SessionMessageTarget } from "./session-message.js";
import type { SessionState } from "../types.js";
import {
  dispatchRefusalText,
  type RoundProgress,
  type WorkOrderDecision,
  type WorkOrderPort,
  type WorkOrderReport,
} from "./work-order.js";
import { WorkOrderDispatch } from "./work-order-dispatch.js";

export interface SessionMessageTurn {
  runId: string;
  trigger: "user" | "wake";
  /** Results handed to this turn. The Host records them with the next dispatch. */
  received: readonly WorkOrderReport[];
  /** Ends the turn of a lead-only group while its members work. */
  waitForReports?: () => void;
  /** Takes that back while the turn still runs. */
  keepGoing?: () => void;
  /** Nothing this wake delivered needs the lead now, apart from members' private notes:
   * at most reports of a step that the Host says to go on waiting for. */
  notesOnly?: boolean;
}

/** A Stop must not wait for the Host. The dispatch then reports itself dropped. */
async function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  signal.throwIfAborted();
  let stop!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
    work.catch(() => {});
  }
}

/**
 * One turn of a team lead. The Host decides and records every dispatch; this
 * only asks it, and knows which of this turn's calls are still on their way.
 * Nothing here survives the turn, retries, schedules or recreates a grant.
 */
export class SessionMessagePlan {
  private readonly peers: ReadonlySet<string>;
  private readonly teamId?: string;
  private routing = 0;
  private sent = false;
  private failed = false;
  /** A dispatch was refused, failed or answered inside its own call. */
  private cameBack = false;
  /** The user joined this turn and still needs an answer from it. */
  private userJoined = false;
  /** A reply to a member asked to end this turn. */
  private parkedByReply = false;
  /** So did a step whose every member has its order. Nothing takes that back. */
  private parkedByStep = false;
  /** Completed inside its own tool call, so nothing will wake the lead for it. */
  private readonly answered = new Map<string, WorkOrderReport>();
  private latest?: { version: number; progress?: RoundProgress };

  constructor(
    private readonly state: SessionState,
    private readonly orders: WorkOrderPort | undefined,
    private readonly turn: SessionMessageTurn,
    readonly coordination?: import("./team-coordination.js").TeamCoordination,
  ) {
    const { steps, members, teamId } = state.sessionMessagePlan!;
    this.teamId = teamId;
    this.peers = new Set(steps?.flat() ?? members);
  }

  isActive(state: SessionState) {
    return this.state === state && !!this.coordination;
  }

  admitted(state: SessionState, target: SessionMessageTarget) {
    if (!this.isActive(state)) throw Error("Team changed.");
    this.coordination!.targets.push(target);
  }

  /**
   * Answering a member finishes the turn only when that was all it was woken for.
   * The user, another member's report or a dispatch that came back still needs the
   * lead, and nothing would wake it for them again.
   */
  afterReply() {
    if (
      !this.turn.waitForReports ||
      !this.turn.notesOnly ||
      this.userJoined ||
      this.routing ||
      this.cameBack ||
      this.coordination?.pending().questions.length
    )
      return;
    this.parkedByReply = true;
    this.turn.waitForReports();
  }

  /** True when a reply had already asked to end the turn, which must now go on. */
  userSpoke(): boolean {
    this.userJoined = true;
    const parked = this.parkedByReply;
    this.parkedByReply = false;
    return parked;
  }

  /** The lead's model has to see this, also when a reply already asked to end the turn. */
  private dispatchCameBack() {
    this.cameBack = true;
    if (!this.parkedByReply || this.parkedByStep) return;
    this.parkedByReply = false;
    this.turn.keepGoing?.();
  }

  /** Filter before the catalog limit so an older team in a large project still works. */
  select(candidates: readonly SessionMessageTarget[]) {
    return candidates.filter((row) => this.peers.has(row?.sessionId));
  }

  /** The target is not offered in this turn, so it never reaches the router. */
  async refuse(targetSessionId: string, allowed: readonly string[], toolCallId?: string) {
    this.dispatchCameBack();
    await this.orders
      ?.decide(this.state.sessionId, this.request(this.order(targetSessionId, toolCallId), allowed))
      // Recorded when possible. The refusal itself does not depend on it.
      .catch(() => {});
  }

  wrap(router: SessionMessageRouter): SessionMessageRouter {
    return async (input) => {
      const { orders } = this;
      if (!orders) throw Error(dispatchRefusalText("team_unverified"));
      const order = this.order(input.target.sessionId, input.toolCallId);
      const dispatch = new WorkOrderDispatch(order, (event) => orders.notify(event));
      let refused = false;
      this.routing++;
      try {
        const allowed = (this.coordination?.targets ?? input.catalog).map(
          ({ sessionId }) => sessionId,
        );
        const decision = await untilAborted(
          orders.decide(this.state.sessionId, this.request(order, allowed)),
          input.signal,
        );
        this.observe(decision);
        if (decision.status === "refused") {
          refused = true;
          throw Error(dispatchRefusalText(decision.reason, decision.step));
        }
        dispatch.accepted();
        input.signal?.throwIfAborted();
        // A delegate returns its answer automatically. It cannot inherit the
        // coordinator's list and send an extra turn back or skip ahead.
        const receipt = await router({
          ...input,
          catalog: [],
          teamId: this.teamId,
          workOrder: dispatch,
          teamPort: this.coordination?.bind(input, dispatch),
        });
        if (!receipt) {
          dispatch.unacknowledged();
          throw Error("No workflow receipt. Do not resend.");
        }
        this.sent = true;
        const { messageId, targetSessionId } = order;
        if (receipt.status === "completed") {
          this.dispatchCameBack();
          this.answered.set(messageId, { messageId, targetSessionId, status: "completed" });
        }
        return receipt;
      } catch (error) {
        this.dispatchCameBack();
        if (!refused) {
          this.failed = true;
          dispatch.dropped(error, input.signal);
        }
        throw error;
      } finally {
        this.routing--;
        this.park();
      }
    };
  }

  private order(targetSessionId: string, toolCallId?: string) {
    return {
      messageId: `session-message-${nanoid(12)}`,
      sourceSessionId: this.state.sessionId,
      targetSessionId,
      sourceRunId: this.turn.runId,
      ...(toolCallId && { toolCallId }),
    };
  }

  /**
   * Who the lead's own saved plan seats at this address. The turn that invited a
   * member can end before its first order reaches the Host, so a later turn must
   * say it again. The Host proves it, and ignores it for a member it already has.
   */
  private invitedProfile(targetSessionId: string) {
    const { members, steps, group } = this.state.sessionMessagePlan!;
    const at = members.indexOf(targetSessionId);
    return at >= 0 && group?.leadOnly && !steps ? group.roster[at + 1]?.profileName : undefined;
  }

  private request(
    { sourceSessionId: _source, ...order }: ReturnType<SessionMessagePlan["order"]>,
    allowed: readonly string[],
  ) {
    const invitedProfile = this.invitedProfile(order.targetSessionId);
    return {
      ...order,
      trigger: this.turn.trigger,
      ...(invitedProfile && { invitedProfile }),
      allowed: allowed.filter((id) => id !== this.state.sessionId),
      received: [...this.turn.received, ...this.answered.values()],
    };
  }

  /** Parallel answers can arrive out of order. */
  private observe({ version, progress }: WorkOrderDecision) {
    if (!this.latest || version >= this.latest.version) this.latest = { version, progress };
  }

  /**
   * A fixed step has a known last recipient. Park the lead only after every
   * dispatch has a real receipt and at least one will wake it. Free groups may
   * still need the model to choose another recipient.
   */
  private park() {
    const progress = this.latest?.progress;
    if (
      this.turn.waitForReports &&
      this.sent &&
      !this.routing &&
      !this.failed &&
      progress?.total &&
      !progress.blocked &&
      !progress.unassigned &&
      progress.pending.some((id) => !this.answered.has(id))
    ) {
      this.parkedByStep = true;
      this.turn.waitForReports();
    }
  }
}
