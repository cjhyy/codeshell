import { announcedDecision, type SessionLiveDecisions } from "@cjhyy/code-shell-host/session-v2";

/** One runtime's live approvals. A lease reserves a decision; commit is one-shot. */
export interface HubApproval {
  requestId: string;
  sessionId: string;
  [key: string]: unknown;
}

/** Private dispatch identity. Never serialized into worker or device messages. */
export interface HubSubmission {
  readonly requestId: string;
}

export interface ApprovalLease {
  requestId: string;
  holderId: string | null;
  expiresAt: number | null;
}

export class ApprovalLeases {
  private readonly entries = new Map<
    string,
    { approval: HubApproval; holderId: string | null; expiresAt: number; submitted?: HubSubmission }
  >();

  constructor(
    private readonly onChange: (lease: ApprovalLease) => void,
    private readonly ttlMs = 30_000,
    private readonly now: () => number = Date.now,
    /** Waiting requests as `sessions/open` and the directory read them. */
    private readonly live?: SessionLiveDecisions,
  ) {}

  /** Requests belong to the worker that raised them; this counts its exits. */
  private generation = 0;

  add(approval: HubApproval) {
    const existing = this.entries.get(approval.requestId);
    if (typeof approval.expiresAt === "number" && approval.expiresAt <= this.now()) return false;
    if (
      existing &&
      (existing.approval.sessionId !== approval.sessionId ||
        existing.approval.generation !== approval.generation ||
        existing.approval.connectionId !== approval.connectionId)
    )
      return false;
    if (!existing && this.entries.size >= 256) throw new Error("too many pending approvals");
    const announced = this.live && announcedDecision(approval, this.generation);
    if (announced && !this.live?.open(announced)) return false;
    if (existing) {
      if (this.live && !announced) return false;
      existing.approval = approval;
      return !existing.submitted;
    }
    this.entries.set(approval.requestId, {
      approval,
      holderId: null,
      expiresAt: 0,
    });
    return true;
  }
  private active(approval: HubApproval) {
    return typeof approval.expiresAt !== "number" || approval.expiresAt > this.now();
  }

  hasSession(sessionId: string): boolean {
    for (const { approval, submitted } of this.entries.values()) {
      if (approval.sessionId === sessionId && (submitted || this.active(approval))) return true;
    }
    return false;
  }

  get(requestId: string): HubApproval | undefined {
    const entry = this.entries.get(requestId);
    return entry && !entry.submitted && this.active(entry.approval) ? entry.approval : undefined;
  }

  snapshot(): HubApproval[] {
    return [...this.entries.values()]
      .filter((entry) => !entry.submitted && this.active(entry.approval))
      .map((entry) => entry.approval);
  }

  /** Read-only companion to snapshot; expired reservations are displayed free.
   * Submitted decisions remain excluded until their worker ACK resolves/retries. */
  snapshotLeases(): ApprovalLease[] {
    const now = this.now();
    return [...this.entries.values()]
      .filter((entry) => !entry.submitted && this.active(entry.approval))
      .map((entry) => ({
        requestId: entry.approval.requestId,
        holderId: entry.expiresAt > now ? entry.holderId : null,
        expiresAt: entry.expiresAt > now ? entry.expiresAt : null,
      }));
  }

  claim(requestId: string, holderId: string): ApprovalLease {
    this.sweep();
    const entry = this.entries.get(requestId);
    if (!entry || entry.submitted || !this.active(entry.approval))
      throw new Error("approval is no longer pending");
    if (entry.holderId && entry.holderId !== holderId) {
      throw new Error("approval is being handled on another device");
    }
    entry.holderId = holderId;
    entry.expiresAt = this.now() + this.ttlMs;
    const lease = { requestId, holderId, expiresAt: entry.expiresAt };
    this.onChange(lease);
    return lease;
  }

  /** Hold until worker acknowledgement; expiry must never permit duplicate decisions. */
  submit(requestId: string, holderId: string): HubSubmission {
    this.claim(requestId, holderId);
    const entry = this.entries.get(requestId)!;
    entry.submitted = { requestId };
    this.live?.submitted(entry.approval.sessionId, requestId, true);
    return entry.submitted;
  }

  release(requestId: string, holderId: string): void {
    const entry = this.entries.get(requestId);
    if (!entry || entry.submitted || entry.holderId !== holderId) return;
    entry.holderId = null;
    entry.expiresAt = 0;
    this.onChange({ requestId, holderId: null, expiresAt: null });
  }

  releaseHolder(holderId: string): void {
    for (const requestId of this.entries.keys()) this.release(requestId, holderId);
  }

  /** An ACK belongs to exactly one dispatch, even after retry or reuse of an id. */
  finishSubmission(submission: HubSubmission, accepted: boolean) {
    const { requestId } = submission;
    const entry = this.entries.get(requestId);
    if (!entry || entry.submitted !== submission) return false;
    if (accepted) return this.resolved(requestId, entry.approval);
    this.retry(requestId);
    return true;
  }

  resolved(requestId: string, route: Record<string, unknown> = {}) {
    const approval = this.entries.get(requestId)?.approval;
    if (!approval) return false;
    if (
      route.connectionId !== approval.connectionId ||
      route.generation !== approval.generation ||
      ((approval.connectionId !== undefined ||
        approval.generation !== undefined ||
        route.sessionId !== undefined) &&
        route.sessionId !== approval.sessionId)
    )
      return false;
    const sessionId = approval.sessionId;
    // The worker recorded this ending itself; the request just stops waiting.
    if (sessionId) this.live?.settle(sessionId, requestId);
    if (this.entries.delete(requestId)) {
      this.onChange({ requestId, holderId: null, expiresAt: null });
    }
    return true;
  }

  retry(requestId: string): void {
    const entry = this.entries.get(requestId);
    if (!entry?.submitted) return;
    this.live?.submitted(entry.approval.sessionId, requestId, false);
    delete entry.submitted;
    entry.holderId = null;
    entry.expiresAt = 0;
    this.onChange({ requestId, holderId: null, expiresAt: null });
  }

  /** The worker is gone: nobody can answer, and what it recorded gets its ending. */
  clear(): void {
    this.live?.closeGeneration(this.generation++);
    for (const requestId of this.entries.keys()) {
      this.entries.delete(requestId);
      this.onChange({ requestId, holderId: null, expiresAt: null });
    }
  }

  sweep(): void {
    for (const [requestId, entry] of this.entries) {
      if (!entry.submitted && entry.holderId && entry.expiresAt <= this.now()) {
        this.release(requestId, entry.holderId);
      }
    }
  }
}
