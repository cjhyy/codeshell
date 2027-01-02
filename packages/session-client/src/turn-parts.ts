import {
  browserHandoff,
  stepFact,
  stepGroups,
  stepRole,
  type SessionItem,
  type SessionItemType,
  type SessionStepGroup,
  type SessionTurn,
  type StepRole,
} from "@cjhyy/code-shell-core/session-v2";
import { shortDuration } from "./turn-line.js";

/** Neighbouring steps of a turn, folded behind one line. */
export interface StepsPart {
  kind: "steps";
  /** The first step's id. It stays when the group grows or is read in full. */
  id: string;
  /** The members this client holds, in order. Fewer than `count` until they are read. */
  items: SessionItem[];
  /** Steps in all. Reasoning is a member and counts as none. */
  count: number;
  byType: Partial<Record<SessionItemType, number>>;
  failed: number;
  declined: number;
  running: boolean;
  startedAt?: number;
  completedAt?: number;
  /** `items` lacks some of the steps, or what they ran and returned. */
  partial: boolean;
}
export type TurnPart = { kind: "item"; id: string; item: SessionItem } | StepsPart;

const order = (a: SessionStepGroup, b: SessionItem) =>
  a.ordinal - b.ordinal || a.ordinalInFrame - b.ordinalInFrame;

function row(item: SessionItem) {
  const { itemId, ordinal, ordinalInFrame, status, type, startedAt, completedAt } = item;
  const fact = stepFact(item);
  return { itemId, ordinal, ordinalInFrame, status, type, fact, startedAt, completedAt };
}

/** A top-level step or reasoning: what a group is made of. */
export const stepItem = (item: SessionItem) =>
  !item.parentItemId && (item.type === "reasoning" || stepRole(row(item)) === "step");

const lines = new WeakSet<SessionItem>();
/** A step as a folded turn needs it: its place, kind and state. What it ran and
 * returned is read when its group opens. */
export function stepLine(item: SessionItem): SessionItem {
  if (!stepItem(item) || browserHandoff(item)) return item;
  const { turnId, itemId, ordinal, ordinalInFrame, updatedOrdinal, status, source } = item;
  const { startedAt, completedAt } = item;
  const line = {
    ...{ turnId, itemId, ordinal, ordinalInFrame, updatedOrdinal, status, source },
    ...(startedAt !== undefined && { startedAt }),
    ...(completedAt !== undefined && { completedAt }),
    type: item.type,
    ...(item.type === "reasoning" && { text: { text: "" } }),
    ...(item.type === "fileChange" && { scope: item.scope }),
    ...("cancelled" in item && item.cancelled && { cancelled: true }),
    ...("toolName" in item && item.toolName !== undefined && { toolName: item.toolName }),
  } as SessionItem;
  lines.add(line);
  return line;
}

/**
 * One turn as it reads: every item that says something in its own place, and
 * the steps between two of them as one group. `items` are the turn's held
 * top-level items in display order. Where the Host sent a step index, groups
 * whose steps were never read are placed and counted from it.
 *
 * `role` lets a client with a drawing of its own for an item place it otherwise.
 */
export function turnParts(
  turn: SessionTurn,
  items: readonly SessionItem[],
  role?: (item: SessionItem) => StepRole | undefined,
): TurnPart[] {
  const index = turn.itemsView === "full" ? undefined : turn.steps;
  const parts: TurnPart[] = [];
  const queue = [...(index?.groups ?? [])];
  // Members of the group being read, and the indexed group it continues.
  let members: SessionItem[] = [];
  let indexed: SessionStepGroup | undefined;
  let todo: SessionItem | undefined;
  let todoAt = 0;
  const close = () => {
    const [own] = stepGroups(members.map(row).filter((member) => stepRole(member) !== "entry"));
    if (own || indexed) parts.push(stepsPart(own, indexed, members, index?.through ?? -1));
    // Quiet items beside no step or reasoning keep their own row.
    else for (const item of members) parts.push({ kind: "item", id: item.itemId, item });
    members = [];
    indexed = undefined;
  };
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    while (queue[0] && order(queue[0], item) <= 0) {
      close();
      indexed = queue.shift();
    }
    if (item.type === "todoList") {
      todo = item;
      todoAt = parts.length;
      continue;
    }
    // Someone has to act on a browser handoff, so it is never folded away.
    const shown = role?.(item) ?? (browserHandoff(item) ? "entry" : stepRole(row(item)));
    if (shown !== "entry") {
      members.push(item);
      continue;
    }
    if (indexed && index && item.ordinal <= index.through && stepRole(row(item)) === "step")
      indexed = beforeCard(indexed, items, i, queue[0], index.through);
    close();
    parts.push({ kind: "item", id: item.itemId, item });
  }
  close();
  for (const group of queue) parts.push(stepsPart(undefined, group, [], index!.through));
  return withTodo(parts, todo, todoAt);
}

// A client can display an operation (e.g. a group dispatch) as a card.
// The card closes the fold. Remove it and the held steps that will follow
// in their own fold from the original index, leaving unread work reachable.
function beforeCard(
  group: SessionStepGroup,
  items: readonly SessionItem[],
  start: number,
  next: SessionStepGroup | undefined,
  through: number,
): SessionStepGroup | undefined {
  const left = { ...group, byType: { ...group.byType } };
  for (let i = start; i < items.length; i++) {
    const item = items[i]!;
    if (item.ordinal > through || (next && order(next, item) <= 0)) break;
    const kind = stepRole(row(item));
    if (kind === "entry") break;
    if (kind !== "step") continue;
    if (--left.count <= 0) return;
    if (item.status === "declined") {
      if (left.declined) left.declined--;
    } else {
      const n = left.byType[item.type] ?? 0;
      if (n > 1) left.byType[item.type] = n - 1;
      else delete left.byType[item.type];
      if (left.failed && item.status === "failed" && stepFact(item) !== "cancelled") left.failed--;
    }
    left.open = left.open?.filter((id) => id !== item.itemId);
  }
  return left;
}

function stepsPart(
  own: SessionStepGroup | undefined,
  indexed: SessionStepGroup | undefined,
  items: SessionItem[],
  through: number,
): StepsPart {
  const base = {
    kind: "steps" as const,
    id: (indexed ?? own)!.itemId,
    items,
  };
  const known = items.filter((item) => item.ordinal <= through && stepRole(row(item)) === "step");
  // Everything the index counted is here: the items tell more than it does.
  if (!indexed || known.length >= indexed.count) {
    const { count = 0, byType = {}, failed = 0, declined = 0 } = own ?? {};
    return {
      ...base,
      count,
      byType,
      failed,
      declined,
      running: !!own?.open,
      startedAt: own?.startedAt,
      completedAt: own?.open ? undefined : own?.completedAt,
      partial: items.some((item) => lines.has(item)),
    };
  }
  // The index as it was read, what has settled since, and the steps begun after it.
  const state = new Map(items.map((item) => [item.itemId, item]));
  const open = (indexed.open ?? []).map((id) => state.get(id));
  const settled = open.filter(
    (item) => item && item.status !== "inProgress" && item.status !== "waiting",
  );
  const [later] = stepGroups(items.filter((item) => item.ordinal > through).map(row));
  const byType = { ...indexed.byType };
  for (const [type, count] of Object.entries(later?.byType ?? {}) as [SessionItemType, number][])
    byType[type] = (byType[type] ?? 0) + count;
  const running = settled.length < open.length || !!later?.open;
  const ended = [
    indexed.completedAt,
    later?.completedAt,
    ...settled.map((item) => item!.completedAt),
  ];
  const completedAt = Math.max(0, ...ended.map((time) => time ?? 0));
  const of = (status: SessionItem["status"]) =>
    settled.filter((item) => item!.status === status && stepFact(item!) !== "cancelled").length;
  return {
    ...base,
    count: indexed.count + (later?.count ?? 0),
    byType,
    failed: (indexed.failed ?? 0) + (later?.failed ?? 0) + of("failed"),
    declined: (indexed.declined ?? 0) + (later?.declined ?? 0) + of("declined"),
    running,
    startedAt: indexed.startedAt ?? later?.startedAt,
    completedAt: running || !completedAt ? undefined : completedAt,
    partial: true,
  };
}

/** The to-do list is one per turn. It reads below the steps that work through it. */
function withTodo(parts: TurnPart[], todo: SessionItem | undefined, at: number): TurnPart[] {
  if (!todo) return parts;
  const steps = parts.reduce((last, part, i) => (part.kind === "steps" ? i : last), -1);
  parts.splice(steps < 0 ? at : steps + 1, 0, { kind: "item", id: todo.itemId, item: todo });
  return parts;
}

/** Whether steps of this turn exist that neither its items nor its index place. */
export function unplacedSteps(turn: SessionTurn, parts: readonly TurnPart[]): boolean {
  if (turn.itemsView === "full" || turn.steps) return false;
  // An operation with its own card (for example a group dispatch) is
  // already placed, even though it is outside the folded step groups.
  const held = parts.reduce(
    (sum, part) =>
      sum + (part.kind === "steps" ? part.count : Number(stepRole(row(part.item)) === "step")),
    0,
  );
  return turn.stats.operations > held;
}

/** How long a finished group ran, when its record tells. */
export function stepsElapsed({ startedAt, completedAt }: StepsPart): number | undefined {
  return startedAt && completedAt && completedAt >= startedAt ? completedAt - startedAt : undefined;
}

export type StepWord = "command" | "read" | "search" | "web" | "edit" | "call";
const words: Partial<Record<SessionItemType, StepWord>> = {
  commandExecution: "command",
  fileRead: "read",
  search: "search",
  webSearch: "web",
  fileChange: "edit",
  mcpToolCall: "call",
  toolCall: "call",
};
const wordOrder: readonly StepWord[] = ["command", "read", "search", "web", "edit", "call"];

/** What a group did, by kind: the counts its line names. */
export function stepCounts({ byType }: Pick<StepsPart, "byType">): [StepWord, number][] {
  const counts = new Map<StepWord, number>();
  for (const [type, count] of Object.entries(byType) as [SessionItemType, number][]) {
    const word = words[type];
    if (word) counts.set(word, (counts.get(word) ?? 0) + count);
  }
  return wordOrder.flatMap((word) => {
    const count = counts.get(word);
    return count ? [[word, count] as [StepWord, number]] : [];
  });
}

export type StepsText =
  | `${StepWord}Steps`
  | "thinkingSteps"
  | "failedSteps"
  | "declinedSteps"
  | "runningSteps";

/** A group's line: what it did, whether some of it failed, and how long it took. */
export function stepsLine(
  part: StepsPart,
  say: (text: StepsText, params: { count: number }) => string,
): string {
  const counts = stepCounts(part).map(([word, count]) => say(`${word}Steps`, { count }));
  const elapsed = part.running ? undefined : stepsElapsed(part);
  return [
    part.running && say("runningSteps", { count: part.count }),
    ...(counts.length || part.declined ? counts : [say("thinkingSteps", { count: 0 })]),
    part.failed && say("failedSteps", { count: part.failed }),
    part.declined && say("declinedSteps", { count: part.declined }),
    elapsed !== undefined && elapsed >= 1000 && shortDuration(elapsed),
  ]
    .filter(Boolean)
    .join(" · ");
}
