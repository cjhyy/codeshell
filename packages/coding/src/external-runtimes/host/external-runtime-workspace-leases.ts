type WithWorkspaceMutation = <T>(
  sessionId: string,
  operation: (beforePersist?: () => Promise<void>) => Promise<T>,
  callerWebContentsId?: number,
) => Promise<T>;

interface Lease {
  beforePersist?: () => Promise<void>;
  end: () => void;
  settled: Promise<unknown>;
}

/**
 * `withWorkspaceMutation` as three calls, so Main can run the mutation while
 * the runtime holds the Session's lifecycle slot:
 *
 * - `begin` waits for the slot, checks the runtime is idle, and holds the slot.
 *   `runtime` says whether a runtime (live or retained) was there.
 * - `beforePersist` rechecks and stops that runtime right before Main persists.
 * - `end` releases the slot.
 */
export class ExternalRuntimeWorkspaceLeases {
  private readonly leases = new Map<string, Lease>();
  private next = 0;
  private closed = false;

  constructor(private readonly withWorkspaceMutation: WithWorkspaceMutation) {}

  begin(
    sessionId: string,
    callerWebContentsId?: number,
  ): Promise<{ lease: string; runtime: boolean }> {
    if (this.closed) return Promise.reject(new Error("workspace mutation lease expired"));
    const lease = `workspace-${++this.next}`;
    const ready = Promise.withResolvers<{ lease: string; runtime: boolean }>();
    const ended = Promise.withResolvers<void>();
    // Register before queuing. Disconnect can retire a lease that is still waiting for its slot.
    const held: Lease = { end: ended.resolve, settled: Promise.resolve() };
    this.leases.set(lease, held);
    held.settled = this.withWorkspaceMutation(
      sessionId,
      async (beforePersist) => {
        if (this.closed) throw new Error("workspace mutation lease expired");
        held.beforePersist = beforePersist;
        ready.resolve({ lease, runtime: beforePersist !== undefined });
        await ended.promise;
      },
      callerWebContentsId,
    )
      .catch(ready.reject)
      .finally(() => this.leases.delete(lease));
    return ready.promise;
  }

  /** The peer can disappear without sending end, including while a second begin is queued. */
  async close(): Promise<void> {
    this.closed = true;
    const held = [...this.leases.values()];
    for (const entry of held) entry.end();
    await Promise.all(held.map((entry) => entry.settled));
  }

  async beforePersist(lease: string): Promise<void> {
    const held = this.leases.get(lease);
    if (this.closed || !held) throw new Error("workspace mutation lease expired");
    await held.beforePersist?.();
  }

  async end(lease: string): Promise<void> {
    const held = this.leases.get(lease);
    if (!held) return;
    this.leases.delete(lease);
    held.end();
    await held.settled;
  }
}
