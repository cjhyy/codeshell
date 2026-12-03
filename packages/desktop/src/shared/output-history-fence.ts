/** One instance per Host generation. The private parent pipe replays active holds before any workbench port. */
export class OutputHistoryFence {
  private readonly sessions = new Map<string, { revision: number; token?: string }>();

  revision(sessionId: string): number {
    return this.sessions.get(sessionId)?.revision ?? 0;
  }

  owns(sessionId: string, token: string): boolean {
    return this.sessions.get(sessionId)?.token === token;
  }

  assertAvailable(sessionId: string, expectedRevision?: number): void {
    const entry = this.sessions.get(sessionId);
    if (
      entry?.token ||
      (expectedRevision !== undefined && expectedRevision !== (entry?.revision ?? 0))
    )
      throw Error(
        "Session output recovery changed; review the current conversation before sending",
      );
  }

  hold(sessionId: string, token: string): void {
    if (this.owns(sessionId, token)) return;
    this.assertAvailable(sessionId);
    if (!this.sessions.has(sessionId) && this.sessions.size >= 8192)
      throw Error("Output recovery fence capacity");
    this.sessions.set(sessionId, { revision: this.revision(sessionId) + 1, token });
  }

  release(sessionId: string, token: string): void {
    if (this.owns(sessionId, token)) delete this.sessions.get(sessionId)!.token;
  }

  capture(sessionId: string): () => void {
    const revision = this.revision(sessionId);
    this.assertAvailable(sessionId, revision);
    return () => this.assertAvailable(sessionId, revision);
  }
}
