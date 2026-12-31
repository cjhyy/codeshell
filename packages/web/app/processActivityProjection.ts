import type { ChatItem } from "../src/lib/streamReducer.js";
import { isBrowserActivityTool } from "../src/lib/browser-activity.js";
import { isInvisibleAssistant } from "./toolDisplayRecords.js";

export type ProcessItem = Extract<ChatItem, { kind: "assistant" | "tool" }>;
export type AnswerItem = Extract<ChatItem, { kind: "assistant" }>;

/** Display projection only: these cards do not establish run/producer identity. */
export interface ProcessActivityGroup {
  kind: "process";
  id: string;
  items: ProcessItem[];
  running: boolean;
}

export interface AnswerActivityGroup {
  kind: "answer";
  id: string;
  items: AnswerItem[];
  partial: boolean;
  pending: boolean;
}

export interface BrowserActivityGroup {
  kind: "browser-activity";
  id: string;
  /** Browser tools of one task, with the same agent's progress narration
   *  between them. Always starts with a tool. */
  items: ProcessItem[];
}

type ToolItem = Extract<ChatItem, { kind: "tool" }>;

function isBrowserHandoff(item: ChatItem): boolean {
  return (
    item.kind === "tool" &&
    (!!item.browserTakeover ||
      !!item.result?.startsWith("Browser handoff: ") ||
      item.args?.action === "request_takeover")
  );
}

export type ProcessActivityRow =
  | ChatItem
  | ProcessActivityGroup
  | AnswerActivityGroup
  | BrowserActivityGroup;

function hasAnswer(item: AnswerItem): boolean {
  return !!item.text || !!item.textDetailRef;
}

/**
 * Match the Session transcript's boundary without changing history items: every
 * text the assistant wrote stays visible in its place, and the thinking and
 * tools between two texts form one process of their own. User messages,
 * errors, approvals/system records and agent changes always remain boundaries.
 */
export function projectProcessActivity(
  items: readonly ChatItem[],
  {
    running = false,
    partial = false,
    standalone,
    groupToolErrors = false,
  }: {
    running?: boolean;
    partial?: boolean;
    standalone?: (item: ChatItem) => boolean;
    groupToolErrors?: boolean;
  } = {},
): ProcessActivityRow[] {
  const rows: ProcessActivityRow[] = [];
  const counts = new Map<string, number>();
  let lastActivity = -1;
  let lastUser = -1;
  items.forEach((item, index) => {
    counts.set(item.id, (counts.get(item.id) ?? 0) + 1);
    if (item.kind === "user") lastUser = index;
    if (item.kind === "assistant" || item.kind === "tool") lastActivity = index;
    // A later user/system/agent record cannot make an older process live again.
    else lastActivity = -1;
  });
  let pending: ProcessItem[] = [];
  let pendingEnd = -1;
  let partialTurn = partial;
  const flush = () => {
    if (!pending.length) return;
    const live =
      running &&
      pendingEnd > lastUser &&
      (pendingEnd === lastActivity || pending.some((item) => !item.done));
    // Text stays where it was said. Tools and the thinking before them fold
    // between two texts; thinking after the last tool belongs to the text it
    // leads to, so that container is stable when the first text delta arrives.
    const groups: ({ process: ProcessItem[] } | { answer: AnswerItem[] })[] = [];
    let run: ProcessItem[] = [];
    const settle = (text?: AnswerItem) => {
      const processEnd = run.reduce((end, item, i) => (item.kind === "tool" ? i : end), -1);
      if (processEnd >= 0) groups.push({ process: run.slice(0, processEnd + 1) });
      const answer = run.slice(processEnd + 1) as AnswerItem[];
      if (text) answer.push(text);
      run = [];
      if (!answer.length) return;
      const last = groups.at(-1);
      if (last && "answer" in last) last.answer.push(...answer);
      else groups.push({ answer });
    };
    for (const item of pending)
      if (item.kind === "assistant" && hasAnswer(item)) settle(item);
      else run.push(item);
    settle();
    groups.forEach((group, index) => {
      const last = index === groups.length - 1;
      if ("process" in group) {
        const { process } = group;
        rows.push({
          kind: "process",
          id: `process:${process[0].id}`,
          items: process,
          running: live && (last || process.some((item) => item.kind === "tool" && !item.done)),
        });
        return;
      }
      const { answer } = group;
      rows.push({
        kind: "answer",
        id: `answer:${answer[0].id}`,
        items: answer,
        partial: partialTurn,
        pending: (live && last) || answer.some((item) => !item.done),
      });
    });
    pending = [];
  };
  let browser: BrowserActivityGroup | undefined;
  const browserStep = (item: ChatItem | undefined): boolean =>
    item?.kind === "tool" && isBrowserActivityTool(item.name) && counts.get(item.id) === 1;
  /** Narration joins only when that agent's next record is another browser
   *  step of the same task (no second handoff); anything else ends the task. */
  const continuesBrowserTask = (group: BrowserActivityGroup, from: number): boolean => {
    const agentId = group.items[0].agentId;
    for (let next = from; next < items.length; next++) {
      const candidate = items[next];
      if (standalone?.(candidate)) return false;
      if (candidate.kind === "assistant" && candidate.agentId === agentId) continue;
      return (
        browserStep(candidate) &&
        (candidate as ToolItem).agentId === agentId &&
        !(isBrowserHandoff(candidate) && group.items.some(isBrowserHandoff))
      );
    }
    return false;
  };
  items.forEach((item, index) => {
    if (standalone?.(item)) {
      flush();
      browser = undefined;
      rows.push(item);
      return;
    }
    if (browserStep(item)) {
      const step = item as ToolItem;
      flush();
      if (
        !browser ||
        browser.items[0].agentId !== step.agentId ||
        (isBrowserHandoff(step) && browser.items.some(isBrowserHandoff))
      ) {
        browser = { kind: "browser-activity", id: "browser:" + item.id, items: [] };
        rows.push(browser);
      }
      browser.items.push(step);
      return;
    }
    // The reply after an activity renders once as its own answer; the activity
    // row does not copy its first sentence.
    if (browser && item.kind === "assistant" && item.agentId === browser.items[0].agentId) {
      if (isInvisibleAssistant(item)) return;
      if (!item.text && !item.done) return;
      if (item.text && counts.get(item.id) === 1 && continuesBrowserTask(browser, index + 1)) {
        browser.items.push(item);
        return;
      }
    }
    browser = undefined;
    const eligible =
      (item.kind === "assistant" ||
        (item.kind === "tool" &&
          (groupToolErrors || !item.error) &&
          !item.browserTakeover &&
          !(item.name === "browser_observe" && item.result?.startsWith("Browser handoff: ")) &&
          !(item.name === "browser_act" && item.args?.action === "request_takeover"))) &&
      item.id &&
      counts.get(item.id) === 1;
    if (!eligible) {
      flush();
      rows.push(item);
      if (item.kind === "user") partialTurn = false;
      return;
    }
    const processItem = item as ProcessItem;
    if (pending.length && pending[0].agentId !== processItem.agentId) flush();
    if (isInvisibleAssistant(processItem)) {
      // Only skip the already invisible shape; never erase reasoning/detail refs.
      if (pending.length) pendingEnd = index;
      return;
    }
    pending.push(processItem);
    pendingEnd = index;
  });
  flush();
  return rows;
}

/** Preserve every in-flight tool (including requests needing attention). */
export function currentProcessItems(items: readonly ProcessItem[]): ProcessItem[] {
  const active = items.filter((item) => !item.done);
  return active.length ? active : items.slice(-1);
}
