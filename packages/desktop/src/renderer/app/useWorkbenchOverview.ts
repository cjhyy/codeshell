import { linkEvidenceFromItems, type LinkEvidence } from "../chat/linkResourceIntents";
import { useMemo, useSyncExternalStore } from "react";
import type { SessionClient, SessionState } from "@cjhyy/code-shell-session-client";
import type { LiveActivity } from "../topbar/liveActivity";
import type { TaskListMessage } from "../types";

type Overview = {
  linkEvidence: LinkEvidence[];
  activity: LiveActivity;
  showActivity: boolean;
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
  let streaming = false;
  for (const item of state.visibleItems) {
    if (item.parentItemId) continue;
    if (
      item.turnId === turn?.turnId &&
      (item.type === "agentMessage" || item.type === "reasoning") &&
      item.status === "inProgress" &&
      item.text.text
    )
      streaming = true;
    if ("text" in item) matches += countMatches(item, item.text.text, query);
    // A finished list belongs to history, not to what is going on now.
    if (item.type === "todoList")
      tasks = item.tasks.every((task) => task.status === "completed")
        ? null
        : { kind: "task_list", id: item.itemId, tasks: item.tasks };
    if (
      item.turnId !== turn?.turnId ||
      !("toolName" in item) ||
      !item.toolName ||
      item.type === "approval" ||
      item.type === "question"
    )
      continue;
    activity.toolCount++;
    const running = item.status === "inProgress";
    if (activity.toolInFlight && !running) continue;
    activity.toolInFlight = running;
    activity.lastToolName = item.toolName;
    const args =
      "args" in item && item.args && "value" in item.args && !("withheld" in item && item.withheld)
        ? item.args.value
        : undefined;
    activity.lastTool = {
      kind: "tool",
      id: item.itemId,
      toolName: item.toolName,
      startedAt: item.startedAt ?? activity.turnStartedAt,
      args: "{}",
      argsLive: args,
      status: running ? "running" : item.status === "failed" ? "failed" : "succeeded",
    };
  }
  const showActivity =
    turn?.status === "inProgress" &&
    !state.hasNewer &&
    !streaming &&
    (!state.status || state.status.runState === "running") &&
    !state.pending?.approvals.length &&
    !state.pending?.questions.length;
  return {
    activity,
    showActivity,
    tasks,
    matches,
    linkEvidence: linkEvidenceFromItems(state.visibleItems),
  };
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
        last.showActivity !== next.showActivity ||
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
