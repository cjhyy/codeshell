import { announcedDecision, type SessionLiveDecisions } from "@cjhyy/code-shell-host/session-v2";

/** One runtime's live approvals. A lease reserves a decision; commit is one-shot. */
export interface HubApproval {
  requestId: string;
  sessionId: string;
  [key: string]: unknown;
}

export interface ApprovalLease {
  requestId: string;
  holderId: string | null;
  expiresAt: number | null;
}

export class ApprovalLeases {
  private readonly entries = new Map<
    string,
    { approval: HubApproval; holderId: string | null; expiresAt: number; submitted: boolean }
  >();

  constructor(
    private readonly onChange: (lease: ApprovalLease) => void,
    private readonly ttlMs = 30_000,
    private readonly now: () => number = Date.now,
    /** Waiting requests as `sessions/open` and the directory read them. */
    private readonly live?: Pick<SessionLiveDecisions, "open" | "settle" | "closeGeneration">,
  ) {}

  /** Requests belong to the worker that raised them; this counts its exits. */
  private generation = 0;

  add(approval: HubApproval): void {
    const existing = this.entries.get(approval.requestId);
    if (existing) {
      // A republished request (the user kept a question open) replaces its
      // payload for later snapshots; the holder lease is unchanged.
      existing.approval = approval;
      return;
    }
    if (this.entries.size >= 256) throw new Error("too many pending approvals");
    this.entries.set(approval.requestId, {
      approval,
      holderId: null,
      expiresAt: 0,
      submitted: false,
    });
    const announced = this.live && announcedDecision(approval, this.generation);
    if (announced) this.live!.open(announced);
  }

  hasSession(sessionId: string): boolean {
    for (const { approval } of this.entries.values()) {
      if (approval.sessionId === sessionId) return true;
    }
    return false;
  }

  get(requestId: string): HubApproval | undefined {
    return this.entries.get(requestId)?.approval;
  }

  snapshot(): HubApproval[] {
    return [...this.entries.values()]
      .filter((entry) => !entry.submitted)
      .map((entry) => entry.approval);
  }

  /** Read-only companion to snapshot; expired reservations are displayed free.
   * Submitted decisions remain excluded until their worker ACK resolves/retries. */
  snapshotLeases(): ApprovalLease[] {
    const now = this.now();
    return [...this.entries.values()]
      .filter((entry) => !entry.submitted)
      .map((entry) => ({
        requestId: entry.approval.requestId,
        holderId: entry.expiresAt > now ? entry.holderId : null,
        expiresAt: entry.expiresAt > now ? entry.expiresAt : null,
      }));
  }

  claim(requestId: string, holderId: string): ApprovalLease {
    this.sweep();
    const entry = this.entries.get(requestId);
    if (!entry || entry.submitted) throw new Error("approval is no longer pending");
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
  submit(requestId: string, holderId: string): HubApproval {
    this.claim(requestId, holderId);
    const entry = this.entries.get(requestId)!;
    entry.submitted = true;
    return entry.approval;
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

  resolved(requestId: string): void {
    const sessionId = this.entries.get(requestId)?.approval.sessionId;
    // The worker recorded this ending itself; the request just stops waiting.
    if (sessionId) this.live?.settle(sessionId, requestId);
    if (this.entries.delete(requestId)) {
      this.onChange({ requestId, holderId: null, expiresAt: null });
    }
  }

  retry(requestId: string): void {
    const entry = this.entries.get(requestId);
    if (!entry) return;
    entry.submitted = false;
    entry.holderId = null;
    entry.expiresAt = 0;
    this.onChange({ requestId, holderId: null, expiresAt: null });
  }

  /** The worker is gone: nobody can answer, and what it recorded gets its ending. */
  clear(): void {
    this.live?.closeGeneration(this.generation++);
    for (const id of this.entries.keys()) this.resolved(id);
  }

  sweep(): void {
    for (const [requestId, entry] of this.entries) {
      if (!entry.submitted && entry.holderId && entry.expiresAt <= this.now()) {
        this.release(requestId, entry.holderId);
      }
    }
  }
}
