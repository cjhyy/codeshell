import { createHash, randomUUID } from "node:crypto";
import {
  listWorkspaceProfiles,
  nativeProfileModel,
  readWorkspaceProfile,
} from "@cjhyy/code-shell-core/internal";
import {
  DIGITAL_HUMAN_TEAM_MEMBER_MAX,
  botContact,
  botInput,
  botNeedsDesktop,
  botPageSize,
  buildTeamBriefings,
  describeBotGroup,
  parseDigitalHumanTeam,
  teamMentions,
  unassignedSessionProject,
  type BotCatalog,
  type BotGroup,
  type BotInput,
  type BotTemplate,
  type DigitalHumanTeam,
  type SessionV3Params,
  type TeamMemberSlot,
} from "@cjhyy/code-shell-core/session-v2";
import type { SessionState, WorkspaceProfile } from "@cjhyy/code-shell-core";
import { listDigitalHumanTeams } from "./digital-human-team-service.js";

type Library = {
  profiles(): Pick<WorkspaceProfile, "name" | "label" | "description" | "runtime">[];
  teams(): DigitalHumanTeam[];
};
const library: Library = {
  profiles: listWorkspaceProfiles,
  teams: listDigitalHumanTeams,
};
type CatalogRequest = Extract<SessionV3Params<"session-v2/sessions/bots">, { kind: "catalog" }>;
const revision = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

function templateFor(team: DigitalHumanTeam, installed: Set<string>): BotTemplate | undefined {
  if (!team.lead || !team.members.every((name) => installed.has(name))) return;
  return {
    id: team.id,
    name: team.name,
    members: team.members,
    lead: team.lead,
    stepCount: team.workflow?.length ?? 0,
    revision: revision(team),
  };
}

/** Only explicitly public fields cross the wire. A template revision binds a
 * selection to the exact playbook without disclosing it to a paired device. */
export function botCatalog(librarySource = library): BotCatalog {
  const contacts = librarySource.profiles().flatMap(({ name, label, description, runtime }) => {
    const summary = description?.trim().slice(0, 240);
    const contact = botContact.safeParse({
      name,
      label,
      ...(summary && { description: summary }),
      ...(botNeedsDesktop({ runtime }) && { startOnDesktop: true }),
    });
    return contact.success ? [contact.data] : [];
  });
  const installed = new Set(contacts.filter((c) => !c.startOnDesktop).map((c) => c.name));
  const teams = librarySource.teams().flatMap((team) => {
    const entry = templateFor(team, installed);
    return entry ? [entry] : [];
  });
  return { contacts, teams };
}

export function botCatalogPage(input: CatalogRequest, source = library) {
  const catalog = botCatalog(source);
  const version = revision(catalog);
  const offset = input.offset ?? 0;
  if ((offset > 0 || input.revision) && version !== input.revision) return;
  const end = offset + botPageSize;
  return {
    kind: "catalog" as const,
    hostId: input.hostId,
    projectId: input.projectId,
    revision: version,
    contacts: catalog.contacts.slice(offset, end),
    teams: catalog.teams.slice(offset, end),
    ...(Math.max(catalog.contacts.length, catalog.teams.length) > end && { next: end }),
  };
}

/** A worker can only bind a model and effort on this private creation
 * receipt. Permission always comes from Host admission. */
export function teamCreationModel(event: Record<string, unknown>) {
  const { model, effort } = event;
  if (model === undefined && effort === undefined) return {};
  if (
    typeof model !== "string" ||
    !model.trim() ||
    model.length > 512 ||
    (effort !== undefined &&
      (typeof effort !== "string" || !["low", "medium", "high", "xhigh"].includes(effort)))
  )
    return;
  return { settings: { model, ...(effort ? { effort } : {}) } };
}

export type BotRunFields = {
  model?: string;
  effort?: string;
  workspaceProfile?: string;
  profileChoice?: { kind: "profile"; name: string };
  sessionBrief?: string;
  sessionMessagePlan?: SessionState["sessionMessagePlan"];
  sessionMessageTargets?: {
    sessionId: string;
    title: string;
    workspaceRoot: string;
    workspaceProfile: string;
  }[];
};

/** Internal address list, never a directory result. An unavailable slot
 * stays in the mention grammar so that removal cannot broaden a request. */
export type BotParticipants = {
  teamId: string;
  group: BotGroup;
  sessionId: string;
  /** `starting`: launched, but not registered yet, so it cannot be selected.
   * `unbound`: available, but a decision relay for it is refused. */
  peers: { id: string; available: boolean; starting?: true; unbound?: true }[];
};

export class BotSelectionError extends Error {}

function noLongerAvailable(): never {
  throw new BotSelectionError("群成员或数字人配置已变化，请刷新后重新选择。");
}

function profileFor(name: string) {
  try {
    const profile = readWorkspaceProfile(name);
    if (profile?.name === name && profile.label.trim()) return profile;
  } catch {
    // Do not put the Host's path or profile contents into a remote receipt.
  }
  return noLongerAvailable();
}

export function botProfileExists(name: string): boolean {
  try {
    return !!profileFor(name);
  } catch {
    return false;
  }
}

export function botRecipients(
  conversation: BotParticipants,
  text: string,
  workspaceRoot: string,
): BotRunFields {
  const { group, peers, sessionId } = conversation;
  if (group.roster.length !== peers.length + 1) noLongerAvailable();
  const roster = group.roster.map((actor, i) => ({
    ...actor,
    sessionId: i === 0 ? sessionId : peers[i - 1]!.id,
  }));
  const selection = teamMentions({ ...group, roster, leadSessionId: sessionId }, text);
  if (selection?.ambiguous) throw new BotSelectionError("有成员重名，请在 @ 列表中重新选择。");
  const requested = selection?.members ?? roster.slice(1);
  const needed = group.steps && new Set(group.steps.flat());
  const targets = requested.filter((actor) => !needed || needed.has(actor.profileName));
  if (!targets.length) noLongerAvailable();
  return {
    sessionMessageTargets: targets.map(({ sessionId: id, profileName, label }) => {
      if (!peers.some((peer) => peer.id === id && peer.available)) noLongerAvailable();
      profileFor(profileName);
      return { sessionId: id, title: label, workspaceRoot, workspaceProfile: profileName };
    }),
  };
}

function selectedTeam(start: Extract<BotInput, { kind: "team" | "group" }>) {
  if (start.kind === "group") {
    return parseDigitalHumanTeam({
      id: "group",
      name: start.name,
      members: start.members,
      lead: start.lead,
      mode: "auto",
    });
  }
  const definition = library.teams().find((t) => t.id === start.id);
  if (!definition?.lead || revision(definition) !== start.revision)
    throw new BotSelectionError("团队配置已更新，请重新选择团队。");
  return parseDigitalHumanTeam(definition);
}

export interface BotTurn {
  projectId: string;
  sessionId: string;
  workspaceRoot: string;
  creating: boolean;
  text: string;
  choice: unknown;
}

function bindLaunch(
  { sessionId, workspaceRoot, text }: BotTurn,
  team: DigitalHumanTeam,
  teamId: string,
  ids: string[],
  expectedLabels?: unknown,
  goal?: string,
  leadOnly?: true,
): BotRunFields {
  const roster: TeamMemberSlot[] = team.members.map((profileName, index) => {
    const profile = profileFor(profileName);
    // Even members omitted by the first @ can receive later assignments.
    // Never start the lead and discover an unsupported peer mid-workflow.
    if (botNeedsDesktop(profile))
      throw new BotSelectionError("群聊暂不支持使用外部运行时的数字人，请在桌面端发起单聊。");
    return { profileName, label: profile.label.trim(), sessionId: ids[index]! };
  });
  // A renamed or swapped contact can make an old @ token unrecognizable.
  // Never silently turn that into an unaddressed request to the whole team.
  if (
    expectedLabels !== undefined &&
    (!Array.isArray(expectedLabels) ||
      expectedLabels.length !== roster.length ||
      roster.some(({ label }, i) => label !== expectedLabels[i]))
  )
    noLongerAvailable();
  const lead = buildTeamBriefings(team, roster, goal, leadOnly).find(
    (slot) => slot.sessionId === sessionId,
  );
  if (!team.lead || !lead?.sessionMessagePlan) noLongerAvailable();
  const group = { ...describeBotGroup(team, roster), ...(leadOnly && { leadOnly }) };
  const peers = lead.sessionMessagePlan.members.map((id) => ({ id, available: true }));
  return {
    workspaceProfile: team.lead,
    profileChoice: { kind: "profile", name: team.lead },
    sessionBrief: lead.text,
    sessionMessagePlan: {
      ...lead.sessionMessagePlan, group, teamId,
      ...(leadOnly && !group.steps && {
        inviteSlots: Array.from({ length: DIGITAL_HUMAN_TEAM_MEMBER_MAX - roster.length },
          () => "s-bot-" + randomUUID()),
      }),
    },
    ...botRecipients({ teamId, sessionId, group, peers }, text, workspaceRoot),
  };
}

/** Only a local workbench has already created private drafts for the roster.
 * Their addresses are constrained by its independently supplied live catalog.
 * Remote inputs cannot name drafts, inject instructions, or enter this path. */
export function prepareWorkbenchGroup(turn: BotTurn, candidates: unknown) {
  if (
    !turn.creating ||
    !turn.choice ||
    typeof turn.choice !== "object" ||
    turn.projectId === unassignedSessionProject ||
    !turn.workspaceRoot ||
    !Array.isArray(candidates)
  )
    noLongerAvailable();
  const { team, teamId, ids, goal, expectedLabels, leadOnly } = turn.choice as Record<
    string,
    unknown
  >;
  const definition = parseDigitalHumanTeam(team);
  if (
    (leadOnly !== undefined && leadOnly !== true) ||
    !definition.lead ||
    !Array.isArray(ids) ||
    ids.length !== definition.members.length ||
    typeof teamId !== "string" ||
    !/^team\.[a-f0-9-]{36}$/.test(teamId) ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => typeof id !== "string" || !/^s-[a-z0-9]{1,12}-[a-f0-9-]{36}$/.test(id)) ||
    ids[definition.members.indexOf(definition.lead)] !== turn.sessionId ||
    (goal !== undefined && (typeof goal !== "string" || goal.length > 512 * 1024))
  )
    noLongerAvailable();
  // The full roster will be eligible on later turns. Validate even the
  // members who have not been addressed by the first message.
  if (
    ids.some(
      (id, index) =>
        !candidates.some(
          (entry) =>
            entry?.sessionId === id && entry.workspaceProfile === definition.members[index],
        ),
    )
  )
    noLongerAvailable();
  return bindLaunch(turn, definition, teamId, ids, expectedLabels, goal, leadOnly);
}

/** Called after reservation, never on an idempotent replay. Only the Host
 * mints addresses for remote drafts. No calls to the model or fan-out here. */
export function prepareBotTurn(turn: BotTurn, conversation?: BotParticipants): BotRunFields {
  const { choice, projectId, sessionId, text, workspaceRoot, creating } = turn;
  const parsed = botInput.safeParse(choice);
  if (!parsed.success || projectId === unassignedSessionProject || !workspaceRoot)
    throw new BotSelectionError("请在可用的项目中选择数字人。");
  const start = parsed.data;
  if (start.kind === "reply") {
    if (
      creating ||
      !conversation ||
      conversation.sessionId !== sessionId ||
      conversation.teamId !== start.teamId
    )
      noLongerAvailable();
    return botRecipients(conversation, text, workspaceRoot);
  }
  if (!creating) throw new BotSelectionError("已有会话不能重新绑定数字人，请新建聊天。");
  try {
    const modelFor = (name: string) => {
      const { runtime } = profileFor(name);
      if (!runtime) return;
      try {
        return nativeProfileModel(workspaceRoot, name);
      } catch {
        throw new BotSelectionError(
          runtime.id === "native"
            ? "数字人的模型或推理强度不可用，请检查数字人配置。"
            : "此数字人使用外部运行时，请在桌面单聊中启动。",
        );
      }
    };
    const profile = (name: string) => ({
      ...modelFor(name),
      workspaceProfile: name,
      profileChoice: { kind: "profile" as const, name },
    });
    if (start.kind === "direct") return profile(start.profile);
    const team = selectedTeam(start);
    const launch = bindLaunch(
      turn,
      team,
      "team." + randomUUID(),
      team.members.map((name) => (name === team.lead ? sessionId : "s-bot-" + randomUUID())),
      start.expectedLabels,
      undefined,
      start.leadOnly,
    );
    return { ...launch, ...modelFor(launch.workspaceProfile!) };
  } catch (error) {
    if (error instanceof BotSelectionError) throw error;
    throw new BotSelectionError("无法创建群聊，请核对团长、成员和团队配置。");
  }
}
