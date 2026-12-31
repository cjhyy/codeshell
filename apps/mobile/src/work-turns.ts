import { removesHistory } from "@cjhyy/code-shell-core/session-v2";
import type { SessionItem, SessionTurn } from "@cjhyy/code-shell-core/session-v2";
import type { PhoneMessageKey, PhoneTranslate } from "./phone-messages";
import type { WorkSelection } from "./work-session-state";
import {
  missingReplies,
  shortDuration,
  turnLine,
  turnState,
} from "@cjhyy/code-shell-session-client";
import { roomDiffLines } from "@codeshell/web/lib/itemDiff";

type State = NonNullable<WorkSelection["session"]>;
export type WorkTurnView = {
  turn: SessionTurn;
  /** Items to draw for this turn, in display order. */
  items: SessionItem[];
  expanded: boolean;
  /** Earlier replies the summary left out; opening the turn shows them. */
  missing: number;
};

/**
 * Turns newest first, each with its visible items. A folded turn keeps only
 * what the shared client selects for the summary: the first user message,
 * its replies in order, waiting requests and errors.
 */
export function workTurns(state: State): WorkTurnView[] {
  const byTurn = new Map<string, SessionItem[]>();
  for (const item of state.visibleItems) {
    if (item.parentItemId) continue;
    const list = byTurn.get(item.turnId);
    if (list) list.push(item);
    else byTurn.set(item.turnId, [item]);
  }
  const expanded = new Set(state.expanded);
  return state.turns
    .map((turn) => {
      const items = byTurn.get(turn.turnId) ?? [];
      const open = expanded.has(turn.turnId);
      return { turn, items, expanded: open, missing: open ? 0 : missingReplies(turn, items) };
    })
    .reverse();
}

/** Whether a turn has anything beyond its summary to open. */
export function hasProcess(turn: SessionTurn) {
  const { operations, subAgents, byType } = turn.stats;
  return (
    operations > 0 ||
    subAgents > 0 ||
    !!byType.reasoning ||
    !!byType.todoList ||
    !!byType.goal ||
    !!byType.contextCompaction
  );
}

const stateWords = {
  inProgress: "turnInProgress",
  waiting: "turnWaiting",
  completed: "turnCompleted",
  stopped: "turnStopped",
  failedShort: "turnFailed",
} as const;

/** The line beside the answer: which model gave it, its state now and its time. */
export function turnStatusLine({ turn, items }: WorkTurnView, t: PhoneTranslate) {
  return turnLine(turn, turnState(turn, items), (word) => t(stateWords[word]));
}

/** The folded line: elapsed time, operation and subagent counts, all from `stats`. */
export function turnSummary(turn: SessionTurn, t: PhoneTranslate, missing = 0) {
  const { operations, subAgents, backgroundRunning } = turn.stats;
  return [
    turn.status === "inProgress"
      ? t("workTurnRunning")
      : turn.durationMs !== undefined
        ? t("workTurnRan", { time: shortDuration(turn.durationMs) })
        : undefined,
    operations ? t("workTurnOperations", { count: operations }) : undefined,
    subAgents ? t("workTurnSubAgents", { count: subAgents }) : undefined,
    backgroundRunning ? t("workTurnBackground", { count: backgroundRunning }) : undefined,
    missing ? t("workTurnMissingReplies", { count: missing }) : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

const labels: Partial<Record<SessionItem["type"], PhoneMessageKey>> = {
  userMessage: "you",
  agentMessage: "reply",
  commandExecution: "workCommand",
  fileChange: "workFileChange",
  question: "workQuestion",
  approval: "workApproval",
  subAgent: "subagent",
  notice: "workError",
};

/** One line per item: its kind and the name the protocol gives it. */
export function itemTitle(item: SessionItem, t: PhoneTranslate) {
  if (item.type === "contextCompaction" && item.boundary === "compact")
    return t(removesHistory(item.strategy) ? "workRemoved" : "workCompacted");
  const label = labels[item.type];
  const name =
    item.type === "commandExecution"
      ? item.command?.text
      : item.type === "fileChange"
        ? item.files?.map((file) => file.path).join(", ")
        : item.type === "subAgent"
          ? (item.name ?? item.description)
          : item.type === "approval"
            ? item.toolName
            : "toolName" in item
              ? item.toolName
              : undefined;
  return [label ? t(label) : t("toolCall"), name?.split("\n")[0]].filter(Boolean).join(" · ");
}

/** Readable text of a fully read item, or undefined when it carries none. */
export function itemText(item: SessionItem): string | undefined {
  switch (item.type) {
    case "userMessage":
    case "agentMessage":
    case "reasoning":
    case "notice":
      return item.text.text;
    case "commandExecution":
      return [item.command?.text, item.result?.text ?? item.error?.text]
        .filter(Boolean)
        .join("\n\n");
    case "fileChange":
      return item.files
        ?.map((file) =>
          [
            file.path +
              (file.added !== undefined || file.removed !== undefined
                ? ` +${file.added ?? 0} -${file.removed ?? 0}`
                : ""),
            file.diff?.text,
          ]
            .filter(Boolean)
            .join("\n"),
        )
        .join("\n\n");
    case "subAgent":
      return [item.description, item.result?.text ?? item.error?.text].filter(Boolean).join("\n\n");
    case "question":
      return item.answer?.text;
    case "approval":
      return item.action.text;
    case "todoList":
      return item.tasks
        .map((task) => `${task.status === "completed" ? "✓" : "·"} ${task.subject}`)
        .join("\n");
    case "goal":
      return item.objective?.text;
    case "contextCompaction":
      return item.transferSummary?.text;
    default:
      return "result" in item ? (item.result?.text ?? item.error?.text) : undefined;
  }
}

/** Requests and errors that must stay visible while their turn is folded. */
export function alwaysVisible(item: SessionItem) {
  return (
    item.type === "notice" ||
    (item.type === "approval" && item.status === "waiting") ||
    (item.type === "question" && (item.status === "waiting" || item.status === "inProgress"))
  );
}

type Of<T extends SessionItem["type"]> = Extract<SessionItem, { type: T }>;
type ChangedFile = NonNullable<Of<"fileChange">["files"]>[number];
export type WorkItemKind = "message" | "command" | "fileChange" | "subAgent" | "generic";

/**
 * Which drawing an item gets, decided by its type alone: messages as chat,
 * commands as terminals, file changes as diffs, subagents as rows that open
 * the subagent screen, everything else as one generic row. Inside an opened
 * turn the messages fold to one line like the steps around them.
 */
export function workItemKind(item: SessionItem, compact = false): WorkItemKind {
  switch (item.type) {
    case "userMessage":
    case "agentMessage":
      return compact ? "generic" : "message";
    case "commandExecution":
      return "command";
    case "fileChange":
      return "fileChange";
    case "subAgent":
      return "subAgent";
    default:
      return "generic";
  }
}

/** What a terminal block shows for a fully read command. */
export function commandTerminal(item: Of<"commandExecution">) {
  return {
    command: item.command?.text,
    output: (item.result ?? item.error)?.text,
    footer:
      item.exitCode !== undefined ? `exit ${item.exitCode}` : item.signal ? item.signal : undefined,
  };
}

/** The diff text of one changed file, classified line by line. */
export function fileDiffLines(file: ChangedFile) {
  if (!file.diff) return undefined;
  return roomDiffLines(file.diff.text, {
    kind: file.status === "added" ? "add" : file.status === "deleted" ? "delete" : "update",
    diffFormat: file.diffFormat ?? "unified",
  });
}

export function changedFileTitle(file: ChangedFile, t: PhoneTranslate) {
  const label = file.status === "added" ? "roomAdded" : file.status === "deleted" ? "roomRemoved" : "roomUpdated";
  return t(label) + " " + (file.movePath ? file.path + " → " + file.movePath : file.path);
}
