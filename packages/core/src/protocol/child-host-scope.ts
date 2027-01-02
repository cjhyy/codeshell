import { nanoid } from "nanoid";
import type { ApprovalRouteTarget } from "../tool-system/permission.js";
import type { RequestAssignment } from "./types.js";

export interface ChildHostFailure {
  failure: "cancelled" | "owner_lost" | "session_closed";
  reason: string;
}

export const PARENT_SESSION_CLOSED: ChildHostFailure = {
  failure: "session_closed",
  reason: "the parent session was closed, so nobody can approve or answer this",
};

/** What one child agent may ask of the client that its parent Session belongs to. */
export class ChildHostScope {
  readonly bindingId = nanoid();
  /** Requests still open at the client. */
  readonly pending = new Set<string>();
  private ended?: ChildHostFailure;
  private refused?: string;

  constructor(
    readonly route: ApprovalRouteTarget,
    readonly sourceSessionId: string,
    readonly agentId: string | undefined,
    readonly runId: string | undefined,
    /** Set when that run is a team assignment. */
    readonly assignment: RequestAssignment | undefined,
    /** Why the parent cannot be asked at this moment. */
    private readonly unavailable: () => ChildHostFailure | undefined,
  ) {}

  /** Why the request the child makes now cannot be put to the client. */
  failure(): ChildHostFailure | undefined {
    const failure = this.ended ?? this.unavailable();
    if (failure?.failure === "session_closed") this.refused = failure.reason;
    return failure;
  }

  /** Refuse whatever is open and whatever follows. False when that had already happened. */
  end(failure: ChildHostFailure): boolean {
    if (this.ended) return false;
    this.ended = failure;
    if (this.pending.size > 0) this.failure();
    return true;
  }

  /** Set once closing the parent left something the child asked for unanswered. */
  get unanswered(): string | undefined {
    return this.refused;
  }
}
