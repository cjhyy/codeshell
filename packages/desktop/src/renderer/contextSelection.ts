import { TranscriptInputAdmissions } from "../shared/transcript-input-admission";
import type { RawTranscriptEvent } from "../preload/types";
import type { PermissionMode } from "./chat/PermissionPill";
import type { Message } from "./types";

export interface SelectableContextTurn {
  turnNumber: number;
  fromEventId: string;
  toEventId: string;
  eventIds: string[];
  preview: string;
  clientMessageId?: string;
  /** Roughly what this turn costs of an external runtime's bounded handoff. */
  handoffChars: number;
  conversationChars: number;
}

const HANDOFF_LINE_CHARS = 12_000;

/** Mirrors the handoff builders: each message or tool line is capped on its own. */
function eventHandoffChars(event: RawTranscriptEvent, includeToolHistory: boolean): number {
  if (!SELECTABLE_TYPES.has(event.type)) return 0;
  let content = event.type === "message" ? event.data.content : event.data;
  if (!includeToolHistory) {
    if (
      event.type === "tool_use" ||
      event.type === "tool_result" ||
      (event.type === "message" && event.data.role === "tool")
    )
      return 0;
    if (Array.isArray(content)) {
      const blocks = content.filter(
        (block) => block?.type !== "tool_use" && block?.type !== "tool_result",
      );
      if (blocks.length === 0) return 0;
      content = blocks;
    }
  }
  const size = typeof content === "string" ? content.length : JSON.stringify(content ?? "").length;
  return Math.min(size, HANDOFF_LINE_CHARS);
}

const SELECTABLE_TYPES = new Set([
  "message",
  "tool_use",
  "tool_result",
  "summary",
  "context_transfer",
]);

export function isSystemReminderText(value: unknown): boolean {
  return (
    typeof value === "string" && /^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/.test(value)
  );
}

function isRealUserEvent(event: RawTranscriptEvent): boolean {
  return (
    event.type === "message" &&
    event.data.role === "user" &&
    event.data.injected !== true &&
    !event.data.steerId &&
    !isSystemReminderText(event.data.content)
  );
}

/** Build selectable complete user turns from raw core events, never renderer ids. */
export function buildSelectableContextTurns(
  events: readonly RawTranscriptEvent[],
  liveTurnActive: boolean,
): SelectableContextTurn[] {
  const turns: SelectableContextTurn[] = [];
  let current: RawTranscriptEvent[] = [];

  const finish = () => {
    if (current.length === 0) return;
    const segment = current;
    current = [];
    // A selectable task starts only at a real user message. Engine-injected
    // role:user messages (including <system-reminder>) continue the preceding
    // task instead of creating phantom user turns in the picker.
    const userEventIndex = segment.findIndex(isRealUserEvent);
    if (userEventIndex < 0) {
      const previous = turns[turns.length - 1];
      if (!previous) return;
      const continuation = segment.filter((event) => event.type !== "session_meta");
      if (continuation.length === 0) return;
      previous.eventIds.push(...continuation.map((event) => event.id));
      previous.handoffChars += continuation.reduce(
        (total, event) => total + eventHandoffChars(event, true),
        0,
      );
      previous.conversationChars += continuation.reduce(
        (total, event) => total + eventHandoffChars(event, false),
        0,
      );
      previous.toEventId = continuation[continuation.length - 1]!.id;
      return;
    }
    const taskTurn = segment.slice(userEventIndex);
    const selectable = taskTurn.filter((event) => SELECTABLE_TYPES.has(event.type));
    if (selectable.length === 0) {
      return;
    }
    const first = selectable[0]!;
    const last = taskTurn[taskTurn.length - 1]!;
    const previewEvent = taskTurn[0];
    const realUserEvent = previewEvent && isRealUserEvent(previewEvent) ? previewEvent : first;
    const previewContent = realUserEvent.data.content;
    turns.push({
      turnNumber: first.turnNumber,
      fromEventId: first.id,
      toEventId: last.id,
      eventIds: taskTurn.map((event) => event.id),
      handoffChars: taskTurn.reduce((total, event) => total + eventHandoffChars(event, true), 0),
      conversationChars: taskTurn.reduce(
        (total, event) => total + eventHandoffChars(event, false),
        0,
      ),
      ...(typeof realUserEvent.data.clientMessageId === "string" &&
      realUserEvent.data.clientMessageId
        ? { clientMessageId: realUserEvent.data.clientMessageId }
        : {}),
      preview:
        typeof previewContent === "string"
          ? previewContent.slice(0, 160)
          : `Turn ${first.turnNumber + 1}`,
    });
  };

  // Raw history retains rejected attempts for audit. They cannot anchor a
  // selection or consume any of its conversation or handoff budget.
  const admissions = new TranscriptInputAdmissions();
  events.forEach((event, index) => admissions.observe(event, index));
  for (const [index, event] of events.entries()) {
    if (admissions.pending(event, index)) continue;
    if (event.type === "session_meta" && current.length === 0) continue;
    current.push(event);
    if (event.type === "turn_boundary") finish();
  }
  if (current.length > 0 && !liveTurnActive) finish();
  return turns;
}

interface ContextSelectableDisplayItem {
  id: string;
  kind: string;
  injected?: boolean;
  text?: string;
  sourceEventId?: string;
  clientMessageId?: string;
}

export interface ContextSelectionDisplayGroup<T extends ContextSelectableDisplayItem> {
  key: string;
  selectionIndex: number | null;
  items: T[];
}

/** Group the rendered transcript into whole task turns for inline selection. */
export function groupStreamItemsIntoContextTurns<T extends ContextSelectableDisplayItem>(
  items: readonly T[],
): ContextSelectionDisplayGroup<T>[] {
  const groups: ContextSelectionDisplayGroup<T>[] = [];
  let current: T[] = [];
  let selectionIndex: number | null = null;

  const flush = () => {
    if (current.length === 0) return;
    groups.push({
      key: `${selectionIndex === null ? "preamble" : `task-${selectionIndex}`}:${current[0]!.id}`,
      selectionIndex,
      items: current,
    });
    current = [];
  };

  for (const item of items) {
    const startsTask =
      item.kind === "user" && item.injected !== true && !isSystemReminderText(item.text);
    if (startsTask) {
      flush();
      selectionIndex = selectionIndex === null ? 0 : selectionIndex + 1;
    }
    current.push(item);
  }
  flush();
  return groups;
}

/** A display window may start anywhere in the raw transcript. Never infer its offset
 * from row positions or text, which can repeat. Refuse incomplete/ambiguous alignment. */
export function alignContextSelectionGroups<T extends ContextSelectableDisplayItem>(
  groups: readonly ContextSelectionDisplayGroup<T>[],
  turns: readonly SelectableContextTurn[],
): ContextSelectionDisplayGroup<T>[] | null {
  const events = new Map<string, number | null>();
  const clients = new Map<string, number | null>();
  const add = (map: Map<string, number | null>, id: string, index: number) => {
    map.set(id, map.has(id) && map.get(id) !== index ? null : index);
  };
  turns.forEach((turn, index) => {
    for (const id of turn.eventIds) add(events, id, index);
    if (turn.clientMessageId) add(clients, turn.clientMessageId, index);
  });
  const aligned: ContextSelectionDisplayGroup<T>[] = [];
  let previous: number | undefined;
  for (const group of groups) {
    if (group.selectionIndex === null) {
      aligned.push(group);
      continue;
    }
    const user = group.items[0]!;
    // Repeated submit identities cannot prove which rendered history owns a range.
    if (user.clientMessageId && clients.get(user.clientMessageId) === null) return null;
    const index = user.sourceEventId
      ? events.get(user.sourceEventId)
      : user.clientMessageId
        ? clients.get(user.clientMessageId)
        : undefined;
    if (index === undefined || index === null || (previous !== undefined && index !== previous + 1))
      return null;
    aligned.push({ ...group, selectionIndex: index });
    previous = index;
  }
  return aligned;
}

/** Picked turns as inclusive event ranges; adjacent picks merge into one range. */
export function selectedTurnRanges(
  turns: readonly SelectableContextTurn[],
  indexes: Iterable<number>,
): Array<{ fromEventId: string; toEventId: string }> {
  const ordered = [...new Set(indexes)].sort((a, b) => a - b);
  const ranges: Array<{ fromEventId: string; toEventId: string }> = [];
  let previous: number | undefined;
  for (const index of ordered) {
    const turn = turns[index];
    if (!turn) throw new Error("Selected turn is outside the available turns");
    if (previous !== undefined && index === previous + 1) {
      ranges[ranges.length - 1]!.toEventId = turn.toEventId;
    } else {
      ranges.push({ fromEventId: turn.fromEventId, toEventId: turn.toEventId });
    }
    previous = index;
  }
  return ranges;
}

export function copyContextPackageOverrides(options: {
  sourceBucket: string;
  targetBucket: string;
  modelOverrides: Record<string, string>;
  permissionOverrides: Record<string, PermissionMode>;
  goalOverrides: Record<string, boolean>;
  defaultModel: string | null;
  defaultPermission: PermissionMode | null;
}): {
  modelOverrides: Record<string, string>;
  permissionOverrides: Record<string, PermissionMode>;
  goalOverrides: Record<string, boolean>;
} {
  const sourceModel = options.modelOverrides[options.sourceBucket] ?? options.defaultModel;
  const sourcePermission =
    options.permissionOverrides[options.sourceBucket] ?? options.defaultPermission;
  return {
    modelOverrides: sourceModel
      ? { ...options.modelOverrides, [options.targetBucket]: sourceModel }
      : options.modelOverrides,
    permissionOverrides: sourcePermission
      ? { ...options.permissionOverrides, [options.targetBucket]: sourcePermission }
      : options.permissionOverrides,
    goalOverrides: { ...options.goalOverrides, [options.targetBucket]: false },
  };
}

/**
 * The summary the source session wrote for one handoff request, read from its
 * own folded messages. `pending` only covers the render that follows the run
 * settling; a stopped or failed turn never yields a summary.
 */
export function handoffSummaryFromTurn(
  messages: readonly Message[],
  clientMessageId: string,
): { status: "ready"; summary: string } | { status: "pending" | "failed" } {
  let request = -1;
  messages.forEach((message, index) => {
    if (message.kind === "user" && message.clientMessageId === clientMessageId) request = index;
  });
  if (request < 0) return { status: "pending" };
  let summary: string | undefined;
  for (const message of messages.slice(request + 1)) {
    if (message.kind === "user") break;
    if (message.kind === "turn_end") return { status: "failed" };
    if (message.kind === "assistant" && message.done && message.text.trim()) {
      summary = message.text.trim();
    }
  }
  return summary ? { status: "ready", summary } : { status: "pending" };
}
