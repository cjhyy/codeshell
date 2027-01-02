import { botGroup } from "./bot-conversation.js";
import { sessionIdSchema } from "./session-id-schema.js";
import type { SessionState } from "../types.js";

type Plan = NonNullable<SessionState["sessionMessagePlan"]>;
const sessionId = sessionIdSchema();

export function validSessionMessagePlan(plan: unknown, source?: string): plan is Plan {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return false;
  if (
    Object.keys(plan).some(
      (key) => !["members", "steps", "teamId", "group", "inviteSlots"].includes(key),
    )
  )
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
  if (members.some((id) => !sessionId.safeParse(id).success)) return false;
  const { group, inviteSlots } = plan as Plan;
  if (inviteSlots !== undefined) {
    if (
      !group?.leadOnly ||
      steps !== undefined ||
      !Array.isArray(inviteSlots) ||
      members.length + inviteSlots.length > 7 ||
      new Set(inviteSlots).size !== inviteSlots.length ||
      inviteSlots.some(
        (id) =>
          typeof id !== "string" ||
          !/^s-bot-[a-f0-9-]{36}$/.test(id) ||
          id === source ||
          members.includes(id),
      )
    )
      return false;
  }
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
