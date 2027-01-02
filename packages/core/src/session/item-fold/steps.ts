/**
 * How the items of one turn read: what the turn says stays in place, and the
 * steps between two such items form one group. The Host's step index and every
 * client apply the same rule here, so a group keeps its id and its members
 * whether its turn was read as a summary or in full.
 */
import type { SessionItem, SessionStepGroup, TurnSteps } from "../../protocol/session-v2.js";
import { browserHandoff } from "./browser.js";
import { sessionItemLimits, type SessionItemType } from "./limits.js";

/**
 * `step`: one counted operation. `quiet`: belongs to the steps around it and
 * adds none. `entry`: stays visible in its own place and ends the group.
 */
export type StepRole = "step" | "quiet" | "entry";

/** What the rule needs of an item. `fact` depends on the type; see `stepFact`. */
export type StepRow = Pick<SessionItem, "itemId" | "ordinal" | "ordinalInFrame" | "status"> & {
  type: SessionItemType;
  fact?: string | null;
  startedAt?: number | null;
  completedAt?: number | null;
};

/** The one value besides type and status that decides an item's role. */
export function stepFact(item: SessionItem): string | undefined {
  switch (item.type) {
    case "fileChange":
      return item.scope;
    case "approval":
      return item.decision;
    case "notice":
      return item.level;
    case "agentMessage":
      return item.text.text.slice(0, 1);
    case "commandExecution":
    case "fileRead":
    case "search":
    case "webSearch":
    case "mcpToolCall":
    case "toolCall":
      if (item.cancelled) return "cancelled";
      return browserHandoff(item)?.state === "waiting" ? "waiting" : undefined;
    default:
      return undefined;
  }
}

export function stepRole(row: Pick<StepRow, "type" | "status" | "fact">): StepRole {
  const { type, status, fact } = row;
  switch (type) {
    case "commandExecution":
    case "fileRead":
    case "search":
    case "webSearch":
    case "mcpToolCall":
    case "toolCall":
      return "step";
    case "fileChange":
      return fact === "tool" ? "step" : "entry";
    case "reasoning":
    case "todoList": // One list per turn, shown in a place of its own.
      return "quiet";
    case "approval":
      // The call it allowed tells the rest of the story.
      return status !== "waiting" && fact === "approved" ? "quiet" : "entry";
    case "notice":
      return fact === "error" ? "entry" : "quiet";
    case "agentMessage":
      return fact ? "entry" : "quiet";
    default:
      return "entry";
  }
}

const opens = (row: StepRow) => stepRole(row) === "step" || row.type === "reasoning";

/**
 * The groups of `rows`, which are one turn's top-level items in display order.
 * A group starts at its first step or reasoning, whose id is the group's.
 */
export function stepGroups<T extends StepRow>(
  rows: Iterable<T>,
  /** Called with every member, steps and reasoning, in order. */
  member?: (group: SessionStepGroup, row: T) => void,
): SessionStepGroup[] {
  const groups: SessionStepGroup[] = [];
  let group: SessionStepGroup | undefined;
  for (const row of rows) {
    const role = stepRole(row);
    if (role === "entry") {
      group = undefined;
      continue;
    }
    if (!opens(row)) continue;
    const { itemId, ordinal, ordinalInFrame } = row;
    if (!group) {
      group = { itemId, ordinal, ordinalInFrame, count: 0, byType: {} };
      groups.push(group);
      if (row.startedAt) group.startedAt = row.startedAt;
    }
    // A step that was refused did nothing, so no kind counts it as done.
    if (row.status !== "declined") group.byType[row.type] = (group.byType[row.type] ?? 0) + 1;
    member?.(group, row);
    if (role !== "step") continue;
    group.count++;
    // Work somebody stopped did not fail.
    if (row.status === "failed" && row.fact !== "cancelled") group.failed = (group.failed ?? 0) + 1;
    if (row.status === "declined") group.declined = (group.declined ?? 0) + 1;
    // The call that hands a browser over returns at once; the step ends when it is given back.
    if (row.status === "inProgress" || row.status === "waiting" || row.fact === "waiting")
      group.open = [...(group.open ?? []), itemId].slice(-sessionItemLimits.stepOpenItems);
    if (row.completedAt) group.completedAt = Math.max(group.completedAt ?? 0, row.completedAt);
  }
  return groups;
}

/**
 * The step index of one turn as a summary carries it. `from` is the oldest
 * reply the summary kept when it left older ones out: the groups before it
 * would stand side by side with nothing between them, so they are only counted.
 */
export function stepIndex(
  all: readonly SessionStepGroup[],
  agents: readonly SessionItem[],
  through: number,
  from?: Pick<SessionItem, "ordinal" | "ordinalInFrame">,
): TurnSteps | undefined {
  const placed = from
    ? all.filter(
        (group) =>
          group.ordinal > from.ordinal ||
          (group.ordinal === from.ordinal && group.ordinalInFrame > from.ordinalInFrame),
      )
    : all;
  const groups = placed.slice(-sessionItemLimits.stepGroups);
  const earlier = all
    .slice(0, all.length - groups.length)
    .reduce((sum, { count }) => sum + count, 0);
  if (!all.length && !agents.length) return undefined;
  return {
    through,
    groups,
    ...(earlier && { earlier }),
    ...(agents.length && { agents: agents.slice(-sessionItemLimits.summaryAgents) }),
  };
}
