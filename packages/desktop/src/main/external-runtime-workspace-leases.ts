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

  constructor(private readonly withWorkspaceMutation: WithWorkspaceMutation) {}

  begin(
    sessionId: string,
    callerWebContentsId?: number,
  ): Promise<{ lease: string; runtime: boolean }> {
    const lease = `workspace-${++this.next}`;
    return new Promise((resolve, reject) => {
      let begun = false;
      let end!: () => void;
      const ended = new Promise<void>((release) => (end = release));
      const settled = this.withWorkspaceMutation(
        sessionId,
        async (beforePersist) => {
          begun = true;
          this.leases.set(lease, { ...(beforePersist ? { beforePersist } : {}), end, settled });
          resolve({ lease, runtime: beforePersist !== undefined });
          await ended;
        },
        callerWebContentsId,
      ).then(
        () => undefined,
        (error: unknown) => {
          if (!begun) reject(error);
        },
      );
    });
  }

  async beforePersist(lease: string): Promise<void> {
    const held = this.leases.get(lease);
    if (!held) throw new Error("workspace mutation lease expired");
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
