import { announcedDecision, SessionApprovals, type ApprovalRoute, type ApprovalSubmission, type SessionLiveDecisions } from "@cjhyy/code-shell-host/session-v2";

/** One runtime's live approvals. A lease reserves a decision; commit is one-shot. */
export interface HubApproval extends ApprovalRoute {
  [key: string]: unknown;
}

/** Private dispatch identity. Never serialized into worker or device messages. */
export type HubSubmission = Readonly<ApprovalRoute & { waiting?: true }>;

export interface ApprovalLease {
  requestId: string;
  holderId: string | null;
  expiresAt: number | null;
}

interface HeldPrompt {
  approval: HubApproval;
  holderId: string | null;
  expiresAt: number;
  submitted?: HubSubmission & { finish: ApprovalSubmission<HeldPrompt>["finish"] };
}

export class ApprovalLeases {
  private readonly entries = new SessionApprovals<HeldPrompt>("producer");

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
    const existing = this.entries.byRequest(approval.requestId);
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
      if (existing.submitted?.waiting) this.finishSubmission(existing.submitted, false);
      return !existing.submitted;
    }
    this.entries.open(approval, {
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
    for (const { approval, submitted } of this.entries.snapshot(true)) {
      if (approval.sessionId === sessionId && (submitted || this.active(approval))) return true;
    }
    return false;
  }

  get(requestId: string): HubApproval | undefined {
    const entry = this.entries.byRequest(requestId);
    return entry && !entry.submitted && this.active(entry.approval) ? entry.approval : undefined;
  }

  snapshot(): HubApproval[] {
    return this.entries.snapshot().filter((entry) => this.active(entry.approval))
      .map((entry) => entry.approval);
  }

  /** Read-only companion to snapshot; expired reservations are displayed free.
   * Submitted decisions remain excluded until their worker ACK resolves/retries. */
  snapshotLeases(): ApprovalLease[] {
    const now = this.now();
    return this.entries.snapshot().filter((entry) => this.active(entry.approval))
      .map((entry) => ({
        requestId: entry.approval.requestId,
        holderId: entry.expiresAt > now ? entry.holderId : null,
        expiresAt: entry.expiresAt > now ? entry.expiresAt : null,
      }));
  }

  claim(requestId: string, holderId: string): ApprovalLease {
    this.sweep();
    const entry = this.entries.byRequest(requestId);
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
  submit(requestId: string, holderId: string, waiting = false): HubSubmission {
    const entry = this.entries.byRequest(requestId);
    // Extending a question never acquires another viewer's lease.
    if (!waiting) this.claim(requestId, holderId);
    // A claim notification can synchronously release, submit or replace a prompt.
    if (!entry || entry !== this.entries.byRequest(requestId) || !this.active(entry.approval) ||
        (!waiting && entry.holderId !== holderId))
      throw new Error("approval is no longer pending");
    const attempt = this.entries.submit(entry.approval);
    if (!attempt) throw new Error("approval is no longer pending");
    const { sessionId, connectionId, generation } = entry.approval;
    entry.submitted = { requestId, sessionId, connectionId, generation, ...(waiting && { waiting: true }), finish: attempt.finish };
    this.live?.submitted(entry.approval.sessionId, requestId, true);
    return entry.submitted;
  }

  release(requestId: string, holderId: string): void {
    const entry = this.entries.byRequest(requestId);
    if (!entry || entry.submitted || entry.holderId !== holderId) return;
    entry.holderId = null;
    entry.expiresAt = 0;
    this.onChange({ requestId, holderId: null, expiresAt: null });
  }

  releaseHolder(holderId: string): void {
    for (const { approval } of this.entries.snapshot()) this.release(approval.requestId, holderId);
  }

  /** An ACK belongs to exactly one dispatch, even after retry or reuse of an id. */
  finishSubmission(submission: HubSubmission, accepted: boolean) {
    const { requestId } = submission;
    const entry = this.entries.byRequest(requestId);
    if (!entry || entry.submitted !== submission) return false;
    if (submission.waiting) {
      if (!entry.submitted.finish("retry")) return false;
      delete entry.submitted;
      this.live?.submitted(entry.approval.sessionId, requestId, false);
      return true;
    }
    if (accepted) {
      if (!entry.submitted.finish("accepted")) return false;
      this.ended(entry.approval);
    } else this.retry(requestId);
    return true;
  }

  resolved(requestId: string, route: Record<string, unknown> = {}) {
    const approval = this.entries.byRequest(requestId)?.approval;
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
    if (!this.entries.resolve(approval)) return false;
    this.ended(approval, route.unwritten);
    return true;
  }

  private ended({ sessionId, requestId }: HubApproval, unwritten?: unknown) {
    if (sessionId) this.live?.settle(sessionId, requestId, unwritten);
    this.onChange({ requestId, holderId: null, expiresAt: null });
  }

  retry(requestId: string): void {
    const entry = this.entries.byRequest(requestId);
    if (!entry?.submitted?.finish("retry")) return;
    this.live?.submitted(entry.approval.sessionId, requestId, false);
    delete entry.submitted;
    entry.holderId = null;
    entry.expiresAt = 0;
    this.onChange({ requestId, holderId: null, expiresAt: null });
  }

  /** The worker is gone: nobody can answer, and what it recorded gets its ending. */
  clear(): void {
    const held = this.entries.snapshot(true);
    this.entries.clear();
    this.live?.closeGeneration(this.generation++);
    for (const { approval: { requestId } } of held) {
      this.onChange({ requestId, holderId: null, expiresAt: null });
    }
  }

  sweep(): void {
    for (const entry of this.entries.snapshot()) {
      if (entry.holderId && entry.expiresAt <= this.now()) {
        this.release(entry.approval.requestId, entry.holderId);
      }
    }
  }
}
