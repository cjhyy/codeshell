import type { TeamWake, WorkOrderDecision } from "@cjhyy/code-shell-core/session-v2";
import {
  newWorkerEpoch,
  type WorkOrderAnswer,
  type WorkOrderCommand,
} from "./session-work-orders.js";

const REGISTRATION_WAIT_MS = 10_000;
const REGISTRATION_POLL_MS = 100;

type Reply = { ok: true } & WorkOrderDecision;
type Refusal = { ok: false; error: string };
const refusal: Refusal = { ok: false, error: "The team record could not decide this dispatch" };

interface TeamWorkOrderHost {
  /** The storage owner runs these one at a time, in the order they are given. */
  run(command: WorkOrderCommand): WorkOrderAnswer | Promise<WorkOrderAnswer>;
  /** Registers a lead whose first input the Host has not observed yet. */
  register?(sessionId: string): void | Promise<void>;
  wait?(ms: number): Promise<void>;
  onError?(error: unknown): void;
}

/**
 * The Host's side of a team, the same for the desktop and the Hub: it names
 * each worker, listens only to the living one, and keeps the record through
 * its storage owner.
 */
export class TeamWorkOrders {
  private readonly workers = new Map<number | string, string>();

  constructor(private readonly host: TeamWorkOrderHost) {}

  /** The value for the new worker's environment. */
  workerStarted(generation: number | string): string {
    // A respawn can come before the exit of the process it replaces is seen.
    void this.workerExited(generation);
    const epoch = newWorkerEpoch(generation);
    this.workers.set(generation, epoch);
    return epoch;
  }

  /** Nothing that this worker still had out can be confirmed any more. */
  async workerExited(generation: number | string): Promise<void> {
    const epoch = this.workers.get(generation);
    if (!epoch) return;
    this.workers.delete(generation);
    await this.attempt({ kind: "workerExited", epoch });
  }

  /** Before the record closes. */
  async close(): Promise<void> {
    await Promise.all([...this.workers.keys()].map((generation) => this.workerExited(generation)));
  }

  /** A private notification. Anything unexpected is dropped, never forwarded. */
  async observe(generation: number | string, params: unknown): Promise<void> {
    const { epoch, event } = (params ?? {}) as { epoch?: unknown; event?: unknown };
    if (typeof epoch !== "string" || this.workers.get(generation) !== epoch) return;
    await this.attempt({ kind: "observe", epoch, event });
  }

  /** `session.workOrder`. Without a clear answer the worker sends nothing. */
  async decide(sourceSessionId: string, request: unknown): Promise<Reply | Refusal> {
    const epoch = (request as { epoch?: unknown } | undefined)?.epoch;
    if (typeof epoch !== "string") return refusal;
    const wait = this.host.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    for (let waited = 0; ; waited += REGISTRATION_POLL_MS) {
      if (!this.living(epoch)) return refusal;
      await this.register(sourceSessionId);
      const answer = await this.attempt({ kind: "decide", sourceSessionId, request });
      if (!this.living(epoch)) {
        // The worker ended while this was decided, so its exit missed the order.
        await this.attempt({ kind: "workerExited", epoch });
        return refusal;
      }
      if (answer === "unregistered") {
        if (waited >= REGISTRATION_WAIT_MS)
          return { ok: true, status: "refused", reason: "team_unverified", version: 0 };
        await wait(REGISTRATION_POLL_MS);
        continue;
      }
      return answer && "status" in answer ? { ok: true, ...answer } : refusal;
    }
  }

  /** What `session.backgroundRun` adds to its answer for a lead. */
  async wake(sessionId: string, args: unknown): Promise<{ team?: TeamWake }> {
    const received = (args as { received?: unknown } | undefined)?.received;
    if (!received) return {};
    const answer = await this.attempt({ kind: "wake", sessionId, received });
    return answer && typeof answer === "object" && "targets" in answer ? { team: answer } : {};
  }

  private living(epoch: string) {
    return [...this.workers.values()].includes(epoch);
  }

  private async register(sessionId: string) {
    try {
      await this.host.register?.(sessionId);
    } catch (error) {
      this.host.onError?.(error);
    }
  }

  private async attempt(command: WorkOrderCommand): Promise<WorkOrderAnswer> {
    try {
      return await this.host.run(command);
    } catch (error) {
      this.host.onError?.(error);
    }
  }
}
