import type { MessagePort } from "node:worker_threads";
import type { MimiProjectionUpdate } from "../../shared/mimi-projection.js";
import type { TaskSource } from "../../main/task-inbox/task-inbox-types.js";

const sessionSources: TaskSource[] = ["session", "external-runtime", "subagent"];
const lifecycle = new Set([
  "session_started",
  "run_result",
  "turn_complete",
  "approval_request",
  "approval_resolved",
  "ask_user",
  "agent_started",
  "agent_completed",
  "background_task_started",
  "background_task_completed",
]);

/** Forward source changes directly from the owning Host to its storage thread. */
export function taskRefreshEvents(port: Pick<MessagePort, "postMessage">) {
  function mark(sources: TaskSource[], id?: string) {
    port.postMessage({ sources, id });
  }
  return {
    mark,
    sessionEvent(sessionId: string, type: unknown) {
      if (typeof type !== "string" || !lifecycle.has(type)) return;
      mark(sessionSources, sessionId);
      if (type.startsWith("background_task_")) mark(["background-shell", "background-job"]);
    },
    projection({ event }: MimiProjectionUpdate) {
      if (event.kind === "session-upsert") mark(sessionSources, event.session.agentSessionId);
      else if (event.kind === "session-remove") mark(sessionSources, event.sessionId);
      else if (event.kind === "reset") mark(sessionSources);
    },
  };
}
