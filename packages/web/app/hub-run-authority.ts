type RunState = { generation: number; running: boolean; revision?: number };

/**
 * The Hub's run state per Session, as answered on one connection.
 *
 * - Absent means unknown: a new connection, or input this page sent or just
 *   saw accepted, starts unknown. Losing a connection or a failed or timed out
 *   read is never evidence that a run ended.
 * - A numbered state (one Hub process numbers its broadcasts and snapshots)
 *   never yields to an older number. A revision-less entry comes from an older
 *   Host and outranks snapshots.
 * - An idle snapshot requested before this page started a run is stale.
 */
export class HubRunAuthority {
  private readonly states = new Map<string, RunState>();
  private readonly starts = new Map<string, number>();

  /** A new connection: states from the previous one no longer apply. */
  clear(): void {
    this.states.clear();
  }

  /** Input this page sent, or just saw accepted, may start a run. */
  forgetIdle(sessionId: string): void {
    if (this.states.get(sessionId)?.running === false) this.states.delete(sessionId);
    this.starts.set(sessionId, (this.starts.get(sessionId) ?? 0) + 1);
  }

  /** Marks taken when a snapshot is requested, to recognize one that crossed a local start. */
  mark(sessionIds: string[]): Array<number | undefined> {
    return sessionIds.map((id) => this.starts.get(id));
  }

  /** Records a snapshot answer; false when it is older than what is known. */
  snapshot(sessionId: string, generation: number, running: boolean, revision: number,
    mark: number | undefined): boolean {
    const known = this.states.get(sessionId);
    if (known && (known.revision ?? Number.MAX_SAFE_INTEGER) > revision) return false;
    if (!running && mark !== this.starts.get(sessionId)) return false;
    this.states.set(sessionId, { generation, running, revision });
    return true;
  }

  /** Records a broadcast; false when an older numbered one arrives late. */
  notice(sessionId: string, generation: number, running: boolean, revision?: number): boolean {
    const known = this.states.get(sessionId);
    if (revision !== undefined && known?.revision !== undefined && known.revision > revision) return false;
    this.states.set(sessionId, { generation, running, ...(revision !== undefined && { revision }) });
    return true;
  }

  running(sessionId: string, generation: number): boolean {
    const known = this.states.get(sessionId);
    return known?.running === true && known.generation === generation;
  }

  /** The Hub said on this connection that the Session is not running. */
  idle(sessionId: string, generation: number | undefined): boolean {
    const known = this.states.get(sessionId);
    return known?.running === false && known.generation === generation;
  }
}
