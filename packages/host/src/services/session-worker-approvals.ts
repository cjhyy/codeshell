import { classifyHostRequest } from "../host-requests.js";
import { SessionApprovals, type ApprovalRoute } from "./session-approvals.js";

export interface WorkerApprovalRoute extends ApprovalRoute {
  expiresAt?: number;
}
interface Prompt {
  line: string;
  route: WorkerApprovalRoute;
}

/** Worker JSON-RPC adapter. Keep the producer's envelope for authorized replay. */
export class SessionWorkerApprovals {
  private readonly pending = new SessionApprovals<Prompt>();
  private workerGeneration?: number;

  constructor(private readonly now: () => number = Date.now) {}

  setWorkerState(generation: number, alive: boolean): void {
    if (!alive || this.workerGeneration !== generation) this.pending.clear();
    this.workerGeneration = generation;
  }

  observeOutboundLine(line: string): void | "stale" {
    let msg: { method?: unknown; params?: Partial<WorkerApprovalRoute> };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const params = msg?.params;
    if (!params || typeof params.requestId !== "string" || !params.requestId) return;
    const { requestId, sessionId, connectionId, generation, expiresAt } = params;
    if (msg.method === "agent/approvalResolved") return this.resolve(requestId, params);
    if (msg.method !== "agent/approvalRequest" || classifyHostRequest(msg, line) ||
        typeof sessionId !== "string" || !sessionId ||
        (expiresAt !== undefined && expiresAt <= this.now())) return;
    const route = { sessionId, requestId, connectionId, generation, expiresAt };
    const prompt = { line, route };
    if (!this.pending.open(route, prompt) && !this.pending.update(route, prompt)) return "stale";
  }

  /** Suppress a mismatched ending on the wire too. Older clients can only
   * distinguish cards by session and request id, not by producer. */
  resolve(requestId: string, route: Partial<WorkerApprovalRoute> = {}): void | "stale" {
    const { sessionId, connectionId, generation } = route;
    if (sessionId !== undefined) {
      if (this.pending.resolve({ sessionId, requestId, connectionId, generation })) return;
      if (this.pending.lookup(sessionId, requestId)) return "stale";
      return; // An ACK can already have retired the entry before publication.
    }
    const matches = this.pending.snapshot(true).filter(p => p.route.requestId === requestId);
    if (!matches.length) return;
    if (matches.length !== 1 || connectionId !== undefined || generation !== undefined ||
        !this.pending.resolve({ sessionId: matches[0]!.route.sessionId, requestId })) return "stale";
  }

  private active() {
    const now = this.now();
    return this.pending.snapshot().filter(({ route }) => {
      if (route.expiresAt === undefined || route.expiresAt > now) return true;
      this.pending.resolve(route);
      return false;
    });
  }

  pendingSessions(ids?: string[]): string[] {
    const sessions = new Set(this.active().map(({ route }) => route.sessionId));
    return ids ? ids.filter(id => sessions.has(id)) : [...sessions];
  }

  replayLines(sessionId: string): string[] {
    return this.active().filter(p => p.route.sessionId === sessionId).map(p => p.line);
  }

  find(sessionId: string, requestId: string): WorkerApprovalRoute | undefined {
    const route = this.pending.lookup(sessionId, requestId)?.route;
    if (!route) return;
    // A deadline limits new answers. Once dispatched, retain the producer
    // route so only its own ending or ACK can settle this submission.
    if (route.expiresAt !== undefined && route.expiresAt <= this.now() && !this.pending.isSubmitted(route)) {
      this.pending.resolve(route);
      return;
    }
    return { ...route };
  }

  begin(route: ApprovalRoute) {
    if (!this.find(route.sessionId, route.requestId)) return;
    return this.pending.submit(route);
  }

  replayAllLines(): string[] {
    return this.active().map(p => p.line);
  }

  forgetSession(sessionId: string): void {
    this.pending.clear(sessionId);
  }
}
