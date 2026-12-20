import { linkEvidenceFromItems, type LinkEvidence } from "../chat/linkResourceIntents";
import { useMemo, useSyncExternalStore } from "react";
import type { SessionClient, SessionState } from "@cjhyy/code-shell-session-client";
import type { LiveActivity } from "../topbar/liveActivity";
import type { Message, TaskListMessage } from "../types";

type Overview = {
  linkEvidence: LinkEvidence[];
  activity: LiveActivity;
  tasks: TaskListMessage | null;
  matches: number;
};
const counts = new WeakMap<object, { query: string; count: number }>();
function countMatches(item: object, raw: string, query: string) {
  if (!query || !raw) return 0;
  const prior = counts.get(item);
  if (prior?.query === query) return prior.count;
  const text = raw.toLowerCase();
  let count = 0;
  for (
    let index = text.indexOf(query);
    index !== -1;
    index = text.indexOf(query, index + query.length)
  )
    count++;
  counts.set(item, { query, count });
  return count;
}

export function countMessageMatches(messages: readonly Message[], search: string) {
  if (!search) return 0;
  const query = search.toLowerCase();
  return messages.reduce(
    (count, m) =>
      m.kind === "user" || m.kind === "assistant" || m.kind === "thinking" || m.kind === "system"
        ? count + countMatches(m, m.text, query)
        : count,
    0,
  );
}

function summarize(state: SessionState, query: string): Overview {
  const turn = state.turns.at(-1);
  let tasks: TaskListMessage | null = null,
    matches = 0;
  const activity: LiveActivity = {
    lastTool: null,
    lastToolName: "",
    turnStartedAt: turn?.startedAt ?? 0,
    toolCount: 0,
    toolInFlight: false,
  };
  for (const item of state.visibleItems) {
    if (item.parentItemId) continue;
    if ("text" in item) matches += countMatches(item, item.text.text, query);
    if (item.type === "todoList") tasks = { kind: "task_list", id: item.itemId, tasks: item.tasks };
    if (
      item.turnId !== turn?.turnId ||
      !("toolName" in item) ||
      !item.toolName ||
      item.type === "approval" ||
      item.type === "question"
    )
      continue;
    activity.toolCount++;
    if (item.status === "inProgress") activity.toolInFlight = true;
    if (!activity.toolInFlight || item.status === "inProgress")
      activity.lastToolName = item.toolName;
  }
  return { activity, tasks, matches, linkEvidence: linkEvidenceFromItems(state.visibleItems) };
}

// Notify the app shell only when its counters or task snapshot change.
// Text deltas still go directly to SessionMessages.
export function useWorkbenchOverview(
  client: SessionClient | undefined,
  sessionId: string | null,
  projectId: string | undefined,
  search: string,
) {
  const store = useMemo(() => {
    let last: Overview | undefined;
    const read = () => {
      if (!client || !sessionId || client.selectedSessionId !== sessionId) return;
      const state = client.current?.state;
      if (
        !state?.session ||
        state.session.projectId !== projectId ||
        state.session.parentSessionId ||
        state.session.kind !== "work" ||
        state.session.source.origin === "cli-room"
      )
        return;
      const next = summarize(state, search.toLowerCase());
      if (
        !last ||
        last.matches !== next.matches ||
        JSON.stringify(last.linkEvidence) !== JSON.stringify(next.linkEvidence) ||
        last.tasks?.tasks !== next.tasks?.tasks ||
        last.tasks?.id !== next.tasks?.id ||
        JSON.stringify(last.activity) !== JSON.stringify(next.activity)
      )
        last = next;
      return last;
    };
    return { read, subscribe: (notify: () => void) => client?.observe(notify) ?? (() => {}) };
  }, [client, sessionId, projectId, search]);
  return useSyncExternalStore(store.subscribe, store.read);
}
