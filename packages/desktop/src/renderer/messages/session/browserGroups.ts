import type { SessionItem, SessionItemOf } from "@cjhyy/code-shell-core/session-v2";

type Tool = SessionItemOf<"toolCall">;
export type Step = Tool & Required<Pick<Tool, "browser" | "uiVisibility" | "toolCallId">>;
export function browserStep(item: SessionItem): item is Step {
  return (
    item.type === "toolCall" &&
    item.source.channel === "native" &&
    !item.withheld &&
    !item.background &&
    !!item.toolCallId &&
    !!item.browser &&
    !!item.uiVisibility
  );
}
export function handoff(item: SessionItem): item is Step {
  return (
    browserStep(item) && (!!item.browser.takeover || item.browser.operation === "request_takeover")
  );
}

// Narration belongs to a task only once a later step confirms it. Never pull
// the trailing reply or narration before an unrelated task into a card.
export function browserGroups(items: SessionItem[], final?: string) {
  const groups: SessionItem[][] = [];
  let card: SessionItem[] | undefined;
  let first: Step | undefined;
  let hasHandoff = false;
  let notes: SessionItem[] = [];
  for (const item of items) {
    if (browserStep(item)) {
      if (
        !card ||
        !first ||
        first.turnId !== item.turnId ||
        first.parentItemId !== item.parentItemId ||
        first.browserBoundary !== item.browserBoundary ||
        (hasHandoff && handoff(item))
      ) {
        groups.push(...notes.map((n) => [n]));
        card = [];
        groups.push(card);
        first = item;
        hasHandoff = false;
      } else card.push(...notes);
      notes = [];
      card.push(item);
      hasHandoff ||= handoff(item);
    } else if (
      card &&
      item.turnId === first?.turnId &&
      !item.parentItemId &&
      !item.source.agentId &&
      item.itemId !== final &&
      !(item.type === "agentMessage" && item.final) &&
      (item.type === "agentMessage" || item.type === "reasoning")
    ) {
      notes.push(item);
    } else {
      groups.push(...notes.map((n) => [n]), [item]);
      notes = [];
      card = undefined;
    }
  }
  return groups.concat(notes.map((n) => [n]));
}
