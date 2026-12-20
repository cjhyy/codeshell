/** Sub-agents, background work, approvals and question closure. */
import { updateChanges } from "./changes.js";
import { holdSegments } from "./segments.js";
import { boundedText } from "./apply.js";
import { admit, remember, FoldContext, newScope, statNames, type FoldTarget } from "./context.js";
import type { BackgroundWorktree, FoldEvent } from "./events.js";
import { foldStateLimits, sessionItemLimits, type SessionItemType } from "./limits.js";
import type { FoldAgent, FoldScope, FoldWork, ItemPatch } from "./types.js";

type Of<T extends FoldEvent["type"]> = Extract<FoldEvent, { type: T }>;

const CLOSED_OUTCOMES = {
  cancelled: "cancelled",
  withdrawn: "withdrawn",
  session_closed: "sessionClosed",
} as const;

/** Where an event's items go. An `agentId` on a scoped event means "inside that agent". */
export function targetFor(c: FoldContext, event: FoldEvent): FoldTarget {
  const agentId = "agentId" in event ? event.agentId : undefined;
  if (typeof agentId === "string" && agentId) {
    // Find the agent's own item first; only an unknown agent falls back to the latest turn.
    const agent =
      c.state.agents[agentId] ?? openAgent(c, agentId, event.runId, { description: "" });
    return {
      turnId: agent.turnId,
      turn: c.turn(agent.turnId),
      parent: { agentId, agent },
      scope: agent.scope,
    };
  }
  const turn = c.turnFor(event.runId);
  return { turnId: turn.turnId, turn, scope: turn.scope };
}

/** Returns false for events this module does not own. */
export function foldWorkEvent(c: FoldContext, event: FoldEvent): boolean {
  switch (event.type) {
    case "agent_start":
      agentStart(c, event);
      return true;
    case "agent_backgrounded": {
      const agent =
        c.state.agents[event.agentId] ??
        openAgent(c, event.agentId, event.runId, {
          description: event.description,
          name: event.name,
          agentType: event.agentType,
        });
      if (agent.done || agent.background) return true;
      agent.background = true;
      agent.counted = true;
      c.background(agent.turnId, 1);
      c.patch(agent.turnId, agent.itemId, { background: true });
      return true;
    }
    case "agent_end": {
      const agent =
        c.state.agents[event.agentId] ??
        openAgent(c, event.agentId, event.runId, {
          description: event.description,
          name: event.name,
          agentType: event.agentType,
        });
      if (agent.done) return true;
      settleAgent(c, agent, {
        status: event.error !== undefined ? "failed" : "completed",
        ...(event.text !== undefined ? { result: boundedText(event.text) } : {}),
        ...(event.error !== undefined ? { error: boundedText(event.error) } : {}),
        ...(event.delivery ? { childSessionId: event.delivery.childSessionId } : {}),
        ...(c.at !== undefined ? { completedAt: c.at } : {}),
      });
      return true;
    }
    case "background_work_started":
      workStarted(c, event);
      return true;
    case "background_work_updated":
      workUpdated(c, event);
      return true;
    case "background_agent_completed":
      workCompleted(c, event);
      return true;
    case "approval_requested": {
      const target = targetFor(c, event);
      if (event.toolCallId && target.scope.tools[event.toolCallId]?.suppressed) return true;
      const seen = (target.scope.approvalsSeen ??= []);
      if (c.state.approvals[event.requestId] || seen.includes(event.requestId)) return true;
      remember(seen, event.requestId, foldStateLimits.waitingRequests);
      c.closeSegments(target.turnId, target.scope);
      const itemId = target.scope.tools[event.requestId]
        ? c.derivedId(target, "approval")
        : c.childId(target, event.requestId);
      c.state.approvals[event.requestId] = {
        turnId: target.turnId,
        itemId,
        ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
        ...(target.parent ? { agentId: target.parent.agentId } : {}),
      };
      c.add(target.turnId, target.parent, itemId, "waiting", {
        type: "approval",
        requestId: event.requestId,
        toolName: event.toolName.slice(0, 256),
        ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
        action: boundedText(event.action),
        ...(event.risk ? { risk: event.risk } : {}),
      });
      return true;
    }
    case "approval_resolved": {
      const request = c.state.approvals[event.requestId];
      if (!request) return true;
      delete c.state.approvals[event.requestId];
      c.patch(request.turnId, request.itemId, {
        status: "completed",
        decision: event.decision,
        decidedBy: event.decidedBy,
        ...(c.at !== undefined ? { completedAt: c.at } : {}),
      });
      if (event.decision === "denied" && request.toolCallId !== undefined) {
        const scope =
          request.agentId !== undefined
            ? c.state.agents[request.agentId]?.scope
            : c.turn(request.turnId)?.scope;
        const tool = scope?.tools[request.toolCallId];
        if (tool) tool.declined = true;
      }
      return true;
    }
    case "question_closed": {
      const request = c.state.questions[event.requestId];
      if (!request) return true;
      delete c.state.questions[event.requestId];
      c.patch(request.turnId, request.itemId, {
        status: "completed",
        outcome: CLOSED_OUTCOMES[event.outcome],
        ...(c.at !== undefined ? { completedAt: c.at } : {}),
      });
      return true;
    }
    default:
      return false;
  }
}

function openAgent(
  c: FoldContext,
  agentId: string,
  runId: string | undefined,
  body: {
    description: string;
    name?: string;
    agentType?: string;
    toolCallId?: string;
    parentAgentId?: string;
  },
): FoldAgent {
  const outer = body.parentAgentId === undefined ? undefined : c.state.agents[body.parentAgentId];
  // A nested agent lives in its parent's turn, wherever the Session is by now.
  const turn = outer ? undefined : c.turnFor(runId);
  const turnId = outer ? outer.turnId : turn!.turnId;
  const suppressed =
    outer?.suppressed ||
    (body.toolCallId !== undefined &&
      (outer?.scope ?? turn?.scope)?.tools[body.toolCallId]?.suppressed);
  if (!suppressed && body.toolCallId !== undefined)
    bindAgentTool(c, turnId, body.toolCallId, body.parentAgentId);
  const agent = admit(c.state.agents, c.state.agentOrder, agentId, {
    turnId,
    itemId: agentId,
    scope: newScope(),
    childCount: 0,
    done: false,
    ...(suppressed ? { suppressed: true as const } : {}),
    ...(outer ? { parentAgentId: body.parentAgentId } : {}),
  });
  if (suppressed) return agent;
  c.add(
    turnId,
    outer ? { agentId: body.parentAgentId!, agent: outer } : undefined,
    agentId,
    "inProgress",
    {
      type: "subAgent",
      agentKind: "native",
      agentId,
      description: body.description.slice(0, 8192),
      ...(body.name !== undefined ? { name: body.name.slice(0, 256) } : {}),
      ...(body.agentType !== undefined ? { agentType: body.agentType.slice(0, 256) } : {}),
      ...(body.toolCallId !== undefined ? { toolCallId: body.toolCallId } : {}),
      childCount: 0,
    },
  );
  return agent;
}

function bindAgentTool(
  c: FoldContext,
  turnId: string,
  toolCallId: string,
  parentAgentId?: string,
): void {
  const agent = parentAgentId ? c.state.agents[parentAgentId] : undefined;
  const scope = agent?.scope ?? c.turn(turnId)?.scope;
  const spawn = scope?.tools[toolCallId];
  if (!spawn || spawn.bound) return;
  if (!spawn.hidden) {
    c.remove(turnId, agent && parentAgentId ? { agentId: parentAgentId, agent } : undefined, [
      spawn,
    ]);
    spawn.hidden = true;
  }
  spawn.bound = true;
}

function agentStart(c: FoldContext, event: Of<"agent_start">): void {
  const known = c.state.agents[event.agentId];
  if (!known) return void openAgent(c, event.agentId, event.runId, event);
  // The agent's own events arrived first; complete the placeholder they created.
  if (known.done) return;
  if (event.toolCallId !== undefined)
    bindAgentTool(c, known.turnId, event.toolCallId, known.parentAgentId);
  c.patch(known.turnId, known.itemId, {
    description: event.description.slice(0, 8192),
    ...(event.name !== undefined ? { name: event.name.slice(0, 256) } : {}),
    ...(event.agentType !== undefined ? { agentType: event.agentType.slice(0, 256) } : {}),
    ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
  });
}

export function closeScope(
  c: FoldContext,
  turnId: string,
  scope: FoldScope,
  completedAt?: number,
  /** A top-level turn without terminal text keeps its segments for late delivery. */
  hold?: true,
): void {
  if (hold) holdSegments(c, turnId, scope);
  else {
    c.closeSegments(turnId, scope);
    delete scope.request;
    delete scope.lastReply;
  }
  for (const tool of Object.values(scope.tools)) {
    if (tool.workId) {
      const work = c.state.works[tool.workId];
      if (work?.foreground && !work.done && !work.agentId) {
        work.done = true;
        work.provisionalFailure = true;
        c.patch(work.turnId, work.itemId, {
          status: "failed",
          ...(completedAt !== undefined ? { completedAt } : {}),
        });
      }
      continue;
    }
    if (tool.hidden || tool.settled) continue;
    c.patch(turnId, tool.itemId, {
      status: "failed",
      ...(tool.type === "question" ? {} : { unfinished: true }),
      ...(completedAt !== undefined ? { completedAt } : {}),
    });
  }
}

export function settleAgent(c: FoldContext, agent: FoldAgent, fields: ItemPatch): void {
  closeScope(c, agent.turnId, agent.scope, fields.completedAt);
  agent.done = true;
  if (agent.counted) {
    delete agent.counted;
    c.background(agent.turnId, -1);
  }
  c.patch(agent.turnId, agent.itemId, fields);
  for (const work of Object.values(c.state.works)) {
    if (work.agentId === agent.itemId) work.done = true;
  }
  for (const nested of Object.values(c.state.agents)) {
    if (
      nested.parentAgentId === agent.itemId &&
      !nested.done &&
      !nested.background &&
      !nested.suppressed
    )
      settleAgent(c, nested, { status: "failed", completedAt: fields.completedAt });
  }
}

function mergeWorktree(
  held: BackgroundWorktree | undefined,
  next: BackgroundWorktree | undefined,
): BackgroundWorktree | undefined {
  if (!held && !next) return undefined;
  const merged = { ...held, ...next };
  return {
    ...(merged.path !== undefined ? { path: merged.path.slice(0, 4096) } : {}),
    ...(merged.branch !== undefined ? { branch: merged.branch.slice(0, 512) } : {}),
    ...(merged.disposition !== undefined ? { disposition: merged.disposition } : {}),
  };
}

function admitWork(c: FoldContext, workId: string, work: FoldWork): FoldWork {
  return admit(c.state.works, c.state.workOrder, workId, work);
}

function workStarted(c: FoldContext, event: Of<"background_work_started">): void {
  const { state } = c;
  const { workId, toolCallId, background } = event;
  const prior = state.works[workId];
  if (prior && !prior.unbound) {
    if (background && prior.foreground && !prior.done) handOff(c, prior);
    return;
  }
  const target = launcher(c, event);
  const { turnId, scope } = target;
  const tool = scope.tools[toolCallId];
  if (tool?.suppressed) {
    if (!prior)
      admitWork(c, workId, { turnId, itemId: tool.itemId, itemType: tool.type, done: true });
    return;
  }
  const worktree = mergeWorktree(prior?.worktree, event.worktree);
  const shared = {
    turnId,
    done: !!prior?.done,
    ...(!background ? { foreground: true as const } : {}),
    ...(event.isolation === "worktree" || worktree ? { isolated: true as const } : {}),
    ...(worktree ? { worktree } : {}),
    ...(event.cwd !== undefined ? { cwd: event.cwd } : {}),
  };
  const register = (entry: FoldWork) => {
    if (prior) {
      delete prior.unbound;
      Object.assign(prior, entry);
    } else admitWork(c, workId, entry);
  };
  if (tool) {
    if (state.browserOwners)
      state.browserOwners = state.browserOwners.filter(
        (o) => o.turnId !== turnId || o.itemId !== tool.itemId,
      );
    tool.workId = workId;
    tool.bound = true;
  }
  const agentWork = event.workKind === "cc" || event.workKind === "agent";
  if (!tool && agentWork)
    scope.tools[toolCallId] = {
      itemId: workId,
      type: "subAgent",
      hidden: true,
      bound: true,
      workId,
    };
  if (agentWork && tool && !tool.hidden) {
    c.remove(turnId, target.parent, [tool]);
    tool.hidden = true;
  }
  if (event.workKind === "agent") {
    const agentId = event.agentId ?? workId;
    const agent =
      state.agents[agentId] ??
      openAgent(c, agentId, turnId, {
        description: event.description,
        toolCallId,
        parentAgentId: target.parent?.agentId,
      });
    register({
      ...shared,
      turnId: agent.turnId,
      itemId: agent.itemId,
      itemType: "subAgent",
      agentId,
      done: agent.done,
    });
    c.patch(agent.turnId, agent.itemId, { workId, ...(background ? { background: true } : {}) });
    if (background && !agent.counted && !agent.done) {
      agent.background = true;
      agent.counted = true;
      c.background(agent.turnId, 1);
    }
    return;
  }
  if (background && !prior?.done) c.background(turnId, 1);
  const counted = background && !prior?.done ? { counted: true as const } : {};
  if (!agentWork) {
    const itemType = event.workKind === "shell" ? "commandExecution" : "toolCall";
    const itemId = tool?.itemId ?? workId;
    if (!tool) scope.tools[toolCallId] = { itemId, type: itemType, workId, provisional: true };
    if (!tool && !prior)
      c.add(turnId, target.parent, itemId, "inProgress", {
        type: itemType,
        workId,
        toolCallId,
        ...(background ? { background: true as const } : {}),
      });
    const receiptFrom =
      prior && prior.itemId !== itemId ? { turnId: prior.turnId, itemId: prior.itemId } : undefined;
    if (tool) {
      c.ops.push({
        op: "patchItem",
        turnId,
        itemId,
        updatedOrdinal: c.ordinal,
        clear: [
          "images",
          "imageCount",
          "browser",
          "browserBoundary",
          "uiVisibility",
          "result",
          "error",
          "isError",
          "completedAt",
          "unfinished",
          "withheld",
        ],
        ...(receiptFrom ? { receiptFrom } : {}),
        fields: {
          workId,
          ...(background ? { background: true } : {}),
          ...(!prior ? { status: "inProgress" as const } : {}),
        },
      });
      if (receiptFrom)
        c.remove(receiptFrom.turnId, undefined, [
          { itemId: receiptFrom.itemId, type: prior!.itemType },
        ]);
    }
    register({ ...shared, ...counted, itemId, itemType: tool?.type ?? itemType });
    return;
  }
  register({ ...shared, ...counted, itemId: workId, itemType: "subAgent" });
  const metadata = {
    workId,
    toolCallId,
    description: event.description.slice(0, 8192),
    ...(event.cli !== undefined ? { cli: event.cli.slice(0, 64) } : {}),
    ...(background ? { background: true as const } : {}),
    ...(event.isolation ? { isolation: event.isolation } : {}),
    ...(worktree ? { worktree } : {}),
    ...(event.cwd !== undefined ? { cwd: event.cwd.slice(0, 4096) } : {}),
    ...(event.originClientMessageId !== undefined
      ? { originClientMessageId: event.originClientMessageId }
      : {}),
  };
  if (prior) return c.patch(turnId, workId, metadata);
  c.add(turnId, target.parent, workId, "inProgress", {
    type: "subAgent",
    agentKind: "externalCli",
    childCount: 0,
    ...metadata,
  });
}

/** A foreground run that outlived its wait keeps its item and becomes background work. */
function handOff(c: FoldContext, work: FoldWork): void {
  delete work.foreground;
  work.counted = true;
  c.background(work.turnId, 1);
  c.patch(work.turnId, work.itemId, { background: true });
}

/** The scope that holds the launching tool call: the turn's own, or a sub-agent's. */
function launcher(c: FoldContext, event: Of<"background_work_started">): FoldTarget {
  if (event.workKind !== "agent" && event.agentId) return targetFor(c, event);
  const origin = event.originClientMessageId;
  const turn =
    (origin && Object.values(c.state.turns).find((t) => t.clientMessageId === origin)) ||
    c.turnFor(event.runId);
  if (!turn.scope.tools[event.toolCallId])
    for (const [agentId, agent] of Object.entries(c.state.agents))
      if (!agent.done && agent.scope.tools[event.toolCallId])
        return {
          turnId: agent.turnId,
          turn: c.turn(agent.turnId),
          parent: { agentId, agent },
          scope: agent.scope,
        };
  return { turnId: turn.turnId, turn, scope: turn.scope };
}

function workUpdated(c: FoldContext, event: Of<"background_work_updated">): void {
  const work = c.state.works[event.workId];
  if (!work) return;
  const worktree = mergeWorktree(work.worktree, event.worktree);
  if (worktree) {
    work.worktree = worktree;
    work.isolated = true;
  }
  const fields: ItemPatch = {
    ...(event.externalSessionId !== undefined
      ? { externalSessionId: event.externalSessionId }
      : {}),
    ...(event.worktree && worktree ? { worktree } : {}),
  };
  if (work.itemType === "subAgent" && Object.keys(fields).length)
    c.patch(work.turnId, work.itemId, fields);
  if (!event.worktree || !worktree || work.files === undefined) return;
  c.patch(work.turnId, `${work.turnId}:fileChange:work:${event.workId}`, { worktree });
  const turn = c.turn(work.turnId);
  if (!turn) return;
  const group = turn.stats.workChanges?.find((entry) => entry.workId === event.workId);
  if (group) {
    group.isolated = true;
    group.worktree = worktree;
    c.touchStats(work.turnId);
  }
  if (turn.workFiles?.some((entry) => entry.workId === event.workId)) {
    turn.workFiles = turn.workFiles.filter((entry) => entry.workId !== event.workId);
    updateChanges(c, turn);
  }
}

/** The turn whose first user message launched the work, when it is still remembered. */
function originTurnId(c: FoldContext, event: Of<"background_agent_completed">): string {
  const origin = event.originClientMessageId;
  const owner =
    origin === undefined
      ? undefined
      : Object.values(c.state.turns).find((turn) => turn.clientMessageId === origin);
  return (owner ?? c.turnFor(event.runId)).turnId;
}

function workCompleted(c: FoldContext, event: Of<"background_agent_completed">): void {
  const { state } = c;
  const workId = event.agentId;
  const kind = event.workKind ?? "agent";
  let work = state.works[workId];
  if (work?.done && !work.provisionalFailure) return;
  if (work) delete work.provisionalFailure;
  const status = event.status === "completed" ? "completed" : "failed";
  const ended =
    Number.isSafeInteger(event.enqueuedAt) && event.enqueuedAt >= 0 ? event.enqueuedAt : c.at;
  const outcome: ItemPatch = {
    status,
    ...(event.finalText !== undefined ? { result: boundedText(event.finalText) } : {}),
    ...(event.error !== undefined ? { error: boundedText(event.error) } : {}),
    ...(event.status === "cancelled" ? { cancelled: true } : {}),
    ...(ended !== undefined ? { completedAt: ended } : {}),
  };
  const agent = state.agents[work?.agentId ?? workId];
  if (agent && (!work || work.agentId !== undefined)) {
    // A native sub-agent: `agent_end` may already have settled it.
    if (work) work.done = true;
    if (!agent.done) settleAgent(c, agent, outcome);
    return;
  }
  if (!work) {
    // No start event was recorded: one finished item, where the work was launched.
    const turnId = originTurnId(c, event);
    const itemType: SessionItemType =
      kind === "shell" ? "commandExecution" : kind === "video" ? "toolCall" : "subAgent";
    work = admitWork(c, workId, {
      done: false,
      unbound: true,
      turnId,
      itemId: workId,
      itemType,
      ...(event.worktree ? { isolated: true as const } : {}),
    });
    if (itemType === "subAgent")
      c.add(turnId, undefined, workId, "inProgress", {
        type: "subAgent",
        agentKind: kind === "cc" ? "externalCli" : "native",
        ...(kind === "cc" ? { workId } : { agentId: workId }),
        description: event.description.slice(0, 8192),
        ...(event.name !== undefined ? { name: event.name.slice(0, 256) } : {}),
        background: true,
        childCount: 0,
      });
    else
      c.add(turnId, undefined, workId, "inProgress", {
        type: itemType as "toolCall",
        workId,
        background: true,
      });
  }
  const worktree = mergeWorktree(work.worktree, event.worktree);
  if (worktree) {
    work.worktree = worktree;
    work.isolated = true;
  }
  const files = [...new Set(event.changedFiles ?? [])];
  c.patch(
    work.turnId,
    work.itemId,
    work.itemType === "subAgent"
      ? {
          ...outcome,
          ...(event.ccSessionId !== undefined ? { externalSessionId: event.ccSessionId } : {}),
          ...(event.changedFiles ? { changedFileCount: files.length } : {}),
          ...(event.permissionDenials ? { permissionDenials: event.permissionDenials } : {}),
          ...(event.sandboxBlocked ? { sandboxBlocked: event.sandboxBlocked } : {}),
          ...(worktree ? { worktree } : {}),
        }
      : {
          ...outcome,
          ...(work.itemType === "commandExecution" && event.command !== undefined
            ? { command: boundedText(event.command) }
            : {}),
          ...(work.itemType === "commandExecution" && event.exitCode !== undefined
            ? { exitCode: event.exitCode }
            : {}),
          ...(work.itemType === "commandExecution" && event.signal !== undefined
            ? { signal: event.signal.slice(0, 64) }
            : {}),
        },
  );
  work.done = true;
  if (work.counted) {
    delete work.counted;
    c.background(work.turnId, -1);
  }
  if (!files.length) return;
  // Files belong to the turn that launched the work, in their own group.
  work.files = files.length;
  c.add(
    work.turnId,
    undefined,
    `${work.turnId}:fileChange:work:${workId}`,
    "completed",
    {
      type: "fileChange",
      scope: "work",
      workId,
      files: files
        .slice(0, sessionItemLimits.filesPerChange)
        .map((path) => ({ path: path.slice(0, 4096) })),
      ...(files.length > sessionItemLimits.filesPerChange ? { filesTruncated: true as const } : {}),
      ...(work.isolated && worktree ? { worktree } : {}),
      ...(ended !== undefined ? { completedAt: ended } : {}),
    },
    false,
  );
  const turn = c.turn(work.turnId);
  if (!turn) return;
  if (!work.isolated) {
    const cwd = event.cwd ?? work.cwd;
    (turn.workFiles ??= []).push({
      workId,
      paths: files.map((path) => path.slice(0, 4096)),
      ...(cwd ? { cwd } : {}),
    });
    updateChanges(c, turn);
  }
  const groups = (turn.stats.workChanges ??= []);
  if (groups.length < statNames)
    groups.push({
      workId,
      files: files.length,
      isolated: work.isolated === true,
      ...(work.isolated && worktree ? { worktree } : {}),
    });
  c.touchStats(work.turnId);
}
