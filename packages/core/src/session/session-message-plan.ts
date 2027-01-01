import { botGroup } from "./bot-conversation.js";
import { assertSafeSessionId } from "./session-paths.js";
import type { SessionMessageRouter, SessionMessageTarget } from "./session-message.js";
import type { BackgroundResultDelivery } from "./background-continuation.js";
import type { SessionState } from "../types.js";

type Plan = NonNullable<SessionState["sessionMessagePlan"]>;

export function validSessionMessagePlan(plan: unknown, source?: string): plan is Plan {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return false;
  if (Object.keys(plan).some((key) => !["members", "steps", "teamId", "group"].includes(key)))
    return false;
  const { members, steps, teamId } = plan as Plan;
  if (
    teamId !== undefined &&
    (typeof teamId !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(teamId))
  )
    return false;
  if (!Array.isArray(members) || !members.length || members.length > 7) return false;
  if (new Set(members).size !== members.length || (source && members.includes(source)))
    return false;
  try {
    for (const id of members) assertSafeSessionId(id);
  } catch {
    return false;
  }
  const { group } = plan as Plan;
  if (group !== undefined) {
    const parsed = botGroup.safeParse(group);
    if (!parsed.success || !teamId || parsed.data.roster.length !== members.length + 1)
      return false;
    const names = parsed.data.roster.map((slot) => slot.profileName);
    if (new Set(names).size !== names.length) return false;
    if (steps === undefined ? group.steps !== undefined : !group.steps) return false;
  }
  if (steps === undefined) return true;
  if (!Array.isArray(steps) || !steps.length || steps.length > 12) return false;
  for (const group of steps) {
    if (!Array.isArray(group) || !group.length || group.length > members.length) return false;
    if (new Set(group).size !== group.length || group.some((id) => !members.includes(id)))
      return false;
  }
  if (group) {
    const names = new Map(members.map((id, i) => [id, group.roster[i + 1]!.profileName]));
    if (
      JSON.stringify(group.steps) !==
      JSON.stringify(steps.map((step) => step.map((id) => names.get(id))))
    )
      return false;
  }
  return true;
}

/**
 * Per-invocation restriction on SendMessageToSession. Only the Host router can
 * execute work. Nothing here sends, retries, schedules or recreates a grant.
 * A live invocation can span multiple automatic result deliveries.
 */
export class SessionMessagePlan {
  private stage = 0;
  private sent = new Set<string>();
  /** A null receipt reserves a peer while its dispatch is running. */
  private pending = new Map<string, string | null>();
  private blocked = false;
  private readonly identity: string;
  private readonly groups?: string[][];
  private readonly teamId?: string;
  private readonly peers: Set<string>;
  private targets: readonly SessionMessageTarget[] = [];

  constructor(state: SessionState) {
    this.identity = SessionMessagePlan.key(state);
    const { steps, members, teamId } = state.sessionMessagePlan!;
    this.teamId = teamId;
    this.groups = steps;
    this.peers = new Set(steps?.flat() ?? members);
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

  /** Re-check this subset through the normal workspace and dispatch checks on every wake. */
  resume(state: SessionState, delivery: BackgroundResultDelivery | undefined) {
    if (!delivery || !this.isActive(state)) return;
    let matched = false;
    for (const { from, to, correlationId, payload } of delivery.results) {
      if (
        !correlationId ||
        to.sessionId !== state.sessionId ||
        from.authority !== "agent" ||
        to.authority !== "system" ||
        payload.workId !== correlationId ||
        payload.workKind !== "agent" ||
        this.pending.get(from.sessionId) !== correlationId
      )
        continue;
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

  wrap(router: SessionMessageRouter): SessionMessageRouter {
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
        const receipt = await router({ ...input, catalog: [], teamId: this.teamId });
        if (!receipt) throw Error("No workflow receipt. Do not resend.");
        if (receipt.status === "completed") this.pending.delete(id);
        else this.pending.set(id, receipt.messageId);
        this.advance();
        return receipt;
      } catch (error) {
        this.blocked = true;
        throw error;
      }
    };
  }
}
