import {
  isOperationLedgerRequest,
  type OperationLedgerRequest,
} from "@cjhyy/code-shell-core/internal/operations";
import type { HostRunOperations, OperationCap } from "../../host/composition/run-operations.js";

type WorkerRun = { runId: string; cap: OperationCap };

/** Only the executor's own session_started stream associates a Run with its private child channel. */
export class WorkerRunOperations {
  private readonly sessions = new Map<string, WorkerRun>();
  /** Every Session this worker has run: a background sub-agent can outlive its parent's Run. */
  private readonly started = new Set<string>();
  private readonly subAgents = new Map<string, WorkerRun>();
  constructor(
    private readonly host: HostRunOperations,
    private readonly active: () => boolean,
  ) {}
  observe(raw: unknown) {
    const message = raw as {
      method?: string;
      params?: {
        sessionId?: string;
        event?: { type?: string; sessionId?: string; runId?: string; agentId?: string };
      };
    } | null;
    if (message?.method !== "agent/streamEvent") return;
    const { sessionId, event } = message.params ?? {};
    if (
      typeof sessionId !== "string" ||
      !event ||
      // A sub-agent's events ride its parent's stream; its completion never ends the parent's Run.
      event.agentId !== undefined ||
      !(event.type === "turn_complete" || event.type === "session_started")
    )
      return;
    const prev = this.sessions.get(sessionId);
    if (event.type === "turn_complete" && event.runId && event.runId !== prev?.runId) return;
    if (event.type === "session_started" && event.runId === prev?.runId) return;
    prev?.cap.close();
    this.sessions.delete(sessionId);
    if (
      event.type === "session_started" &&
      sessionId === event.sessionId &&
      typeof event.runId === "string"
    ) {
      this.started.add(sessionId);
      this.open(this.sessions, sessionId, event.runId);
    }
  }
  private open(
    runs: Map<string, WorkerRun>,
    sessionId: string,
    runId: string,
    parentSessionId?: string,
  ) {
    if (runs.size >= 128) return;
    let cap: OperationCap;
    try {
      cap = this.host.open(
        sessionId,
        runId,
        () => this.active() && runs.get(sessionId)?.cap === cap,
        parentSessionId,
      );
    } catch {
      return;
    }
    const run = { runId, cap };
    runs.set(sessionId, run);
    return run;
  }
  /** Its parent's stream does not announce a sub-agent's Run, so the first request opens it. */
  private subAgent(request: OperationLedgerRequest) {
    if (!isOperationLedgerRequest(request)) return;
    const { sessionId, runId, parentSessionId, method } = request;
    const prev = this.subAgents.get(sessionId);
    if (prev?.runId === runId) return prev;
    if (
      !this.started.has(parentSessionId!) ||
      (method !== "prepare" && method !== "sealForFinalization")
    )
      return;
    prev?.cap.close();
    this.subAgents.delete(sessionId);
    return this.open(this.subAgents, sessionId, runId, parentSessionId);
  }
  async run(request: OperationLedgerRequest, current: () => boolean) {
    if (!current()) throw new Error("Operation executor stopped");
    const child = request?.parentSessionId !== undefined;
    const run = child ? this.subAgent(request) : this.sessions.get(request?.sessionId);
    if (!run || run.runId !== request.runId) throw new Error("Operation Run unavailable");
    try {
      return await run.cap.run(request);
    } finally {
      if (child && request.method === "sealForFinalization") {
        run.cap.close();
        if (this.subAgents.get(request.sessionId) === run) this.subAgents.delete(request.sessionId);
      }
    }
  }
  close() {
    for (const runs of [this.sessions, this.subAgents]) {
      for (const run of runs.values()) run.cap.close();
      runs.clear();
    }
    this.started.clear();
  }
}
