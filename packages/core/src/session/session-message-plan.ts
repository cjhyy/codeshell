import type { SessionMessageRouter, SessionMessageTarget } from "./session-message.js";
import type { BackgroundResultDelivery } from "./background-continuation.js";
import type {
  NotificationEnvelope,
  ResultEnvelope,
} from "../tool-system/builtin/agent-notifications.js";
import { TeamCoordination } from "./team-coordination.js";
import type { SessionState } from "../types.js";

/**
 * Per-invocation restriction on SendMessageToSession. Only the Host router can
 * execute work. Nothing here sends, retries, schedules or recreates a grant.
 * A live invocation can span multiple automatic result deliveries.
 */
export class SessionMessagePlan {
  readonly coordination?: TeamCoordination;
  private stage = 0;
  private sent = new Set<string>();
  /** A null receipt reserves a peer while its dispatch is running. */
  private pending = new Map<string, string | null>();
  private blocked = false;
  private identity: string;
  private readonly groups?: string[][];
  private readonly teamId?: string;
  private readonly peers: Set<string>;
  private targets: readonly SessionMessageTarget[] = [];

  constructor(state: SessionState) {
    this.identity = SessionMessagePlan.key(state);
    const { steps, members, teamId } = state.sessionMessagePlan!;
    this.teamId = teamId;
    this.groups = steps;
    if (state.sessionMessagePlan?.group?.leadOnly) this.coordination = new TeamCoordination();
    this.peers = new Set(steps?.flat() ?? members);
  }

  /** Only the owning run may adopt a new Host-issued slot after confirmation. */
  admitted(state: SessionState, peer: SessionMessageTarget) {
    this.identity = SessionMessagePlan.key(state);
    this.peers.add(peer.sessionId);
    this.targets = [...this.targets, peer];
  }

  private static key(state: SessionState) {
    return JSON.stringify([
      state.sessionId,
      state.startedAt,
      state.project,
      state.sessionMessagePlan,
    ]);
  }

  /** An intervening question must not make already dispatched work sendable again. */
  isActive(state: SessionState) {
    return (
      this.identity === SessionMessagePlan.key(state) &&
      !this.blocked &&
      (!this.groups || this.stage < this.groups.length)
    );
  }

  /** Filter before the catalog limit so an older team in a large project still works. */
  select(candidates: readonly SessionMessageTarget[]) {
    const selected = candidates.filter((row) => this.peers.has(row?.sessionId));
    // A fresh user input may remove a peer. Never revive a stale candidate on
    // a later wake, even if no new message was sent during this input.
    this.targets = this.targets.filter((old) =>
      selected.some(
        (row) =>
          row.sessionId === old.sessionId &&
          row.workspaceRoot === old.workspaceRoot &&
          row.workspaceProfile === old.workspaceProfile,
      ),
    );
    return selected;
  }

  private matches(state: SessionState, { from, to, correlationId, payload }: ResultEnvelope) {
    return (
      !!correlationId &&
      to.sessionId === state.sessionId &&
      from.authority === "agent" &&
      to.authority === "system" &&
      payload.workId === correlationId &&
      payload.workKind === "agent" &&
      this.pending.get(from.sessionId) === correlationId
    );
  }

  /** Only a live, fully dispatched lead-only step can batch successful replies.
   * Leave the originals in the mailbox for the next result or foreground input.
   * Failures, mixed work and cold recovery follow normal wake-up rules. */
  waitingForReports(state: SessionState, items: readonly NotificationEnvelope[]): boolean {
    if (
      !state.sessionMessagePlan?.group?.leadOnly ||
      !this.groups ||
      !this.isActive(state) ||
      this.sent.size !== this.groups[this.stage]?.length ||
      this.pending.size < 2 ||
      [...this.pending.values()].includes(null)
    )
      return false;
    const received = new Set<string>();
    for (const item of items) {
      if (item.kind !== "result" || item.delivery !== "idle-drain") continue;
      if (item.payload.status !== "completed" || !this.matches(state, item)) return false;
      received.add(item.from.sessionId);
    }
    return received.size > 0 && received.size < this.pending.size;
  }

  /** Re-check this subset through the normal workspace and dispatch checks on every wake. */
  resume(state: SessionState, delivery: BackgroundResultDelivery | undefined) {
    if (!delivery || !this.isActive(state)) return;
    let matched = false;
    for (const result of delivery.results) {
      if (this.coordination?.consume(result, state.sessionId)) {
        matched = true;
        continue;
      }
      if (!this.matches(state, result)) continue;
      const { from, payload } = result;
      matched = true;
      if (payload.status !== "completed") this.blocked = true;
      this.pending.delete(from.sessionId);
    }
    if (!matched || this.blocked) return;
    this.advance();
    return this.targets;
  }

  private advance() {
    if (
      this.groups &&
      this.pending.size === 0 &&
      this.sent.size === this.groups[this.stage]?.length
    ) {
      this.stage++;
      this.sent.clear();
    }
  }

  /** Read after a matched delivery. Never infer progress from the model's
   * text, or reconstruct the live cursor from a saved roster. */
  stepProgress() {
    if (!this.groups || this.blocked) return;
    const current = this.groups[this.stage];
    return {
      finished: this.stage,
      total: this.groups.length,
      unassigned: current ? current.length - this.sent.size : 0,
      pending: this.pending.size,
    };
  }

  wrap(router: SessionMessageRouter, waitForReports?: () => void): SessionMessageRouter {
    return async (input) => {
      const id = input.target.sessionId;
      const group = this.groups?.[this.stage];
      if (this.blocked) throw Error("Workflow blocked. Report the failed step to the user.");
      if (!this.peers.has(id)) throw Error("Session is outside the team.");
      if (this.groups && !group)
        throw Error("Workflow finished. Summarize the results without sending again.");
      if (group && (!group.includes(id) || this.sent.has(id))) {
        throw Error(
          `Step ${this.stage + 1}: send once to each assigned Session and wait for all replies.`,
        );
      }
      if (this.pending.has(id)) throw Error("Wait for this member's reply before following up.");
      if (group?.some((peer) => !input.catalog.some((target) => target.sessionId === peer))) {
        throw Error(
          "A required workflow Session is unavailable. Do not substitute another Session.",
        );
      }
      // Reserve synchronously before a second, parallel tool call can race this one.
      if (group) this.sent.add(id);
      this.pending.set(id, null);
      this.targets = input.catalog;
      try {
        // A delegate returns its answer automatically. It cannot inherit the
        // coordinator's list and send an extra turn back or skip ahead.
        const receipt = await router({
          ...input, catalog: [], teamId: this.teamId,
          ...(this.coordination && { teamPort: this.coordination.bind(input) }),
        });
        if (!receipt) throw Error("No workflow receipt. Do not resend.");
        if (receipt.status === "completed") this.pending.delete(id);
        else this.pending.set(id, receipt.messageId);
        // A fixed step has a known last recipient. Park the lead only after
        // every dispatch has a real receipt and at least one will wake it.
        // Free groups may still need the model to choose another recipient.
        if (
          waitForReports &&
          group &&
          !this.blocked &&
          this.sent.size === group.length &&
          this.pending.size &&
          ![...this.pending.values()].includes(null)
        ) {
          waitForReports();
        }
        this.advance();
        return receipt;
      } catch (error) {
        this.blocked = true;
        throw error;
      }
    };
  }
}
