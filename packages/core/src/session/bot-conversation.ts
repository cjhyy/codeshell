import { z } from "zod";
import {
  DIGITAL_HUMAN_ID_RE,
  DIGITAL_HUMAN_TEAM_MEMBER_MAX,
  DIGITAL_HUMAN_TEAM_MEMBER_MIN,
  DIGITAL_HUMAN_TEAM_NAME_LIMIT,
  TEAM_WORKFLOW_STEP_LIMIT,
} from "./digital-human-team.js";
import { teamMemberStates, teamPhases, workOrderReasons, workOrderStatuses } from "./work-order.js";

const profile = z.string().regex(DIGITAL_HUMAN_ID_RE);
const label = z.string().trim().min(1).max(120);
const name = z.string().trim().min(1).max(DIGITAL_HUMAN_TEAM_NAME_LIMIT);
const members = z
  .array(profile)
  .min(DIGITAL_HUMAN_TEAM_MEMBER_MIN)
  .max(DIGITAL_HUMAN_TEAM_MEMBER_MAX);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const actor = z.strictObject({ profileName: profile, label });

/** The order is the lead, followed by the peers in plan.members order.
 * No Session ids, private prompts, credentials, model settings or paths. */
// Per-launch, independent of the reusable team's roster and workflow.
const leadOnly = z.literal(true).optional();
export const botGroup = z.strictObject({
  leadOnly,
  name,
  roster: z.array(actor).min(DIGITAL_HUMAN_TEAM_MEMBER_MIN).max(DIGITAL_HUMAN_TEAM_MEMBER_MAX),
  steps: z
    .array(
      z
        .array(profile)
        .min(1)
        .max(DIGITAL_HUMAN_TEAM_MEMBER_MAX - 1),
    )
    .min(1)
    .max(TEAM_WORKFLOW_STEP_LIMIT)
    .optional(),
});
export type BotGroup = z.infer<typeof botGroup>;

export const botContact = z.strictObject({
  name: profile,
  label,
  description: z.string().max(240).optional(),
  /** Applies to new chats only. Existing Sessions retain their own binding. */
  startOnDesktop: z.literal(true).optional(),
});
export type BotContact = z.infer<typeof botContact>;
const template = z.strictObject({
  id: profile,
  name,
  members,
  lead: profile,
  revision,
  stepCount: z.number().int().min(0).max(TEAM_WORKFLOW_STEP_LIMIT),
});
export type BotTemplate = z.infer<typeof template>;
export type BotCatalog = { contacts: BotContact[]; teams: BotTemplate[] };

// Display names make up the @ grammar. A client may pin the names it
// displayed, in membership order. The Host only uses them for comparison.
const expectedLabels = z
  .array(label)
  .min(DIGITAL_HUMAN_TEAM_MEMBER_MIN)
  .max(DIGITAL_HUMAN_TEAM_MEMBER_MAX)
  .optional();

/** A choice on an ordinary first input. The Host binds the actual Sessions. */
export const botStart = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("direct"), profile }),
  z.strictObject({
    kind: z.literal("group"),
    name,
    members,
    lead: profile,
    expectedLabels,
    leadOnly,
  }),
  z.strictObject({ kind: z.literal("team"), id: profile, revision, expectedLabels, leadOnly }),
]);
export type BotStart = z.infer<typeof botStart>;
export const botInput = z.union([
  botStart,
  z.strictObject({
    kind: z.literal("reply"),
    teamId: z.string().regex(/^team\.[a-zA-Z0-9_-]{1,123}$/),
  }),
]);
export type BotInput = z.infer<typeof botInput>;

export const teamRunPageSize = 200;
const orderId = z.string().min(1).max(256);
const count = z.number().int().min(0);
const member = z.strictObject({
  profileName: profile,
  /** `unavailable`: this reader may not see the member, so nothing else is said about it. */
  state: z.enum([...teamMemberStates, "unavailable"]),
});
const order = z.strictObject({
  messageId: orderId,
  /** The dispatch in the lead's own history: that turn's item with the tool call's id. */
  turnId: orderId.optional(),
  toolCallId: orderId.optional(),
  /** Absent when the lead named a Session outside its team. */
  member: profile.optional(),
  round: count,
  /** Counted from 0. */
  step: count.optional(),
  status: z.enum(workOrderStatuses),
  reason: z.enum(workOrderReasons).optional(),
  createdAt: count,
  startedAt: count.optional(),
  /** Since when the member waits for the lead's answer. Absent without an open question. */
  askedAt: count.optional(),
  finishedAt: count.optional(),
  /** When the lead received the result. */
  reportedAt: count.optional(),
});
/** The Host's record of a team, under the same public rule as `botGroup`.
 * Members follow the roster without the lead. Orders are newest first, so the
 * current round comes before older ones, and leave out members the reader may
 * not see. `before` continues with older orders. */
export const teamRunView = z.strictObject({
  version: count,
  round: count,
  phase: z.enum(teamPhases),
  steps: z.strictObject({ total: count, finished: count }).optional(),
  members: z.array(member).max(DIGITAL_HUMAN_TEAM_MEMBER_MAX - 1),
  orders: z.array(order).max(teamRunPageSize),
  before: orderId.optional(),
});
export type TeamRunView = z.infer<typeof teamRunView>;

export const botPageSize = 32;
const offset = z.number().int().min(0).max(100_000);
export function botDirectoryMethod(id: z.ZodString, sessionId: z.ZodString) {
  const scope = { hostId: id, projectId: id };
  return {
    params: z.discriminatedUnion("kind", [
      z.strictObject({
        ...scope,
        kind: z.literal("catalog"),
        offset: offset.optional(),
        revision: revision.optional(),
      }),
      z.strictObject({
        ...scope,
        kind: z.literal("group"),
        sessionId,
        // A paired viewer can request a replay of an already listed peer's
        // pending cards without making that peer its selected Session.
        relayFor: z.strictObject({ teamId: id, sessionId }).optional(),
      }),
      z.strictObject({
        ...scope,
        kind: z.literal("run"),
        sessionId,
        before: orderId.optional(),
      }),
    ]),
    result: z.discriminatedUnion("kind", [
      z.strictObject({
        ...scope,
        kind: z.literal("catalog"),
        revision,
        contacts: z.array(botContact).max(botPageSize),
        teams: z.array(template).max(botPageSize),
        next: offset.optional(),
      }),
      z.strictObject({
        ...scope,
        kind: z.literal("group"),
        sessionId,
        teamId: z.string().min(1).max(128),
        group: botGroup.nullable(),
        unavailable: z.array(profile).max(DIGITAL_HUMAN_TEAM_MEMBER_MAX - 1),
        /** Available members of a lead-only team whose requests `relayFor` would
         * refuse: show those in the member's own chat, never the lead's. Sent
         * only when there is one, because shipped clients refuse unknown fields.
         * Absent, every available member can be relayed: a Host from before the
         * field calls the others unavailable. */
        unrelayable: z
          .array(profile)
          .max(DIGITAL_HUMAN_TEAM_MEMBER_MAX - 1)
          .optional(),
      }),
      z.strictObject({
        ...scope,
        kind: z.literal("run"),
        sessionId,
        teamId: z.string().min(1).max(128),
        /** null: no verifiable record, as for a team from before it existed. */
        run: teamRunView.nullable(),
      }),
    ]),
  };
}
