/** Producer-owned address. An adapter, never the answering client, supplies the route. */
export interface ApprovalRoute {
  sessionId: string;
  requestId: string;
  connectionId?: string;
  generation?: number;
}

export type ApprovalOutcome = "accepted" | "retry" | "unknown";
export interface ApprovalSubmission<T> {
  readonly value: T;
  /** False if no transition occurred, including a reply to an earlier dispatch. */
  finish(outcome: ApprovalOutcome): boolean;
}

interface Entry<T> {
  route: ApprovalRoute;
  value: T;
  submitting?: symbol;
}

/**
 * One arbiter per producer. Callers authorize the viewer before entering.
 * Callbacks and wire envelopes stay local to the producer. An unresolved
 * dispatch cannot be reclaimed by lease expiry, a replay, or a new viewer.
 */
export class SessionApprovals<T> {
  private readonly entries = new Map<string, Entry<T>>();

  /** Hub leases and locally generated UUIDs have a producer-wide namespace.
   * Worker and room request IDs may repeat across sessions. */
  constructor(private readonly scope: "session" | "producer" = "session") {}

  private key({ sessionId, requestId }: ApprovalRoute) {
    return this.scope === "producer" ? requestId : JSON.stringify([sessionId, requestId]);
  }

  get size() { return this.entries.size; }

  byRequest(requestId: string) {
    if (this.scope !== "producer") throw new Error("Session identity required");
    return this.entries.get(requestId)?.value;
  }

  open(route: ApprovalRoute, value: T): boolean {
    const id = this.key(route);
    if (this.entries.has(id)) return false;
    const { sessionId, requestId, connectionId, generation } = route;
    this.entries.set(id, { route: { sessionId, requestId, connectionId, generation }, value });
    return true;
  }

  /** The producer may drop a deadline without replacing an outstanding dispatch. */
  update(route: ApprovalRoute, value: T): boolean {
    const entry = this.match(route);
    if (!entry) return false;
    entry.value = value;
    return true;
  }

  private match(route: ApprovalRoute) {
    const entry = this.entries.get(this.key(route));
    return entry && entry.route.sessionId === route.sessionId && entry.route.connectionId === route.connectionId &&
      entry.route.generation === route.generation ? entry : undefined;
  }

  /** For adapters handling producer events, including while a reply is in flight. */
  lookup(sessionId: string, requestId: string) {
    const entry = this.entries.get(this.key({ sessionId, requestId }));
    return entry?.route.sessionId === sessionId ? entry.value : undefined;
  }

  isSubmitted(route: ApprovalRoute): boolean {
    return this.match(route)?.submitting !== undefined;
  }

  snapshot(includeSubmitted = false): T[] {
    const result: T[] = [];
    for (const entry of this.entries.values())
      if (includeSubmitted || !entry.submitting) result.push(entry.value);
    return result;
  }

  /** Mark before returning control to any observer, even a synchronous one. */
  submit(route: ApprovalRoute): ApprovalSubmission<T> | undefined {
    const entry = this.match(route);
    if (!entry || entry.submitting) return;
    const id = this.key(route);
    const attempt = Symbol();
    entry.submitting = attempt;
    return {
      value: entry.value,
      finish: (outcome) => {
        if (this.entries.get(id) !== entry || entry.submitting !== attempt || outcome === "unknown")
          return false;
        if (outcome === "accepted") this.entries.delete(id);
        else delete entry.submitting;
        return true;
      },
    };
  }

  /** A synchronous decision is terminal before a local adapter resolves or notifies. */
  take(route: ApprovalRoute): T | undefined {
    const submission = this.submit(route);
    if (submission?.finish("accepted")) return submission.value;
  }

  /** Only the original producer may end a question independently of its reply. */
  resolve(route: ApprovalRoute): T | undefined {
    const entry = this.match(route);
    if (!entry) return;
    this.entries.delete(this.key(route));
    return entry.value;
  }

  clear(sessionId?: string) {
    if (sessionId === undefined) this.entries.clear();
    else for (const [id, entry] of this.entries)
      if (entry.route.sessionId === sessionId) this.entries.delete(id);
  }
}
