import { removesHistory } from "@cjhyy/code-shell-core/session-v2";
import type { SessionItem, SessionTurn } from "@cjhyy/code-shell-core/session-v2";
import type { PhoneMessageKey, PhoneTranslate } from "./phone-messages";
import type { WorkSelection } from "./work-session-state";
import {
  missingReplies,
  shortDuration,
  stepsLine,
  teamEntries,
  turnLine,
  turnParts,
  turnState,
  unplacedSteps,
  type StepsPart,
  type TeamEntries,
  type TeamScope,
  type TurnPart,
} from "@cjhyy/code-shell-session-client";
import { roomDiffLines } from "@codeshell/web/lib/itemDiff";

type State = NonNullable<WorkSelection["session"]>;
export type WorkTurnView = {
  turn: SessionTurn;
  /** The held items of this turn, in display order. */
  items: SessionItem[];
  /** The question that began it, above everything else. */
  first?: SessionItem;
  /** The rest as it reads: each text in place, the steps between two of them folded. */
  parts: TurnPart[];
  /** What the Host's team record makes of some of them. */
  team?: TeamEntries;
  /** The diffs of the whole turn, once they were read. */
  changes?: Of<"fileChange">;
  expanded: boolean;
  /** Earlier replies the summary left out; reading the turn shows them. */
  missing: number;
  /** An older computer did not say where the steps are. */
  unplaced: boolean;
};

/**
 * Turns newest first, each with its texts, requests and errors in place and the
 * steps between them as groups. The shared client decides what a group is.
 */
export function workTurns(state: State, team?: TeamScope): WorkTurnView[] {
  const entries = team && teamEntries(state.visibleItems, team);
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
      const first = items.find((item) => item.itemId === turn.firstUserItemId);
      const changes = turn.stats.changedFiles?.count
        ? items.find(
            (item): item is Of<"fileChange"> => item.type === "fileChange" && item.scope === "turn",
          )
        : undefined;
      const parts = turnParts(
        turn,
        items.filter((item) => item !== first && item !== changes),
        entries && ((item) => (entries.has(item) ? "entry" : undefined)),
      );
      const missing = missingReplies(turn, items);
      const unplaced = !missing && unplacedSteps(turn, parts);
      return {
        turn,
        items,
        first,
        parts,
        team: entries,
        changes,
        expanded: open,
        missing,
        unplaced,
      };
    })
    .reverse();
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

/** What a turn without a recorded model says instead, and the work it left running. */
export function turnSummary(turn: SessionTurn, t: PhoneTranslate, status?: string) {
  const { backgroundRunning } = turn.stats;
  return [
    status ??
      (turn.status === "inProgress"
        ? t("workTurnRunning")
        : turn.durationMs !== undefined
          ? t("workTurnRan", { time: shortDuration(turn.durationMs) })
          : undefined),
    backgroundRunning ? t("workTurnBackground", { count: backgroundRunning }) : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** One group's line. */
export const stepsTitle = (part: StepsPart, t: PhoneTranslate) =>
  stepsLine(part, (text, params) => t(text, params));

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

type Of<T extends SessionItem["type"]> = Extract<SessionItem, { type: T }>;
type ChangedFile = NonNullable<Of<"fileChange">["files"]>[number];
export type WorkItemKind = "message" | "command" | "fileChange" | "subAgent" | "generic";

/**
 * Which drawing an item gets, decided by its type alone: messages as chat,
 * commands as terminals, file changes as diffs, subagents as rows that open
 * the subagent screen, everything else as one generic row.
 */
export function workItemKind(item: SessionItem): WorkItemKind {
  switch (item.type) {
    case "userMessage":
    case "agentMessage":
      return "message";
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
  const label =
    file.status === "added"
      ? "roomAdded"
      : file.status === "deleted"
        ? "roomRemoved"
        : "roomUpdated";
  return t(label) + " " + (file.movePath ? file.path + " → " + file.movePath : file.path);
}
