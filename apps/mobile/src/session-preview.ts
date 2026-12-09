/**
 * Display-only memory of the transcript rows this app run last showed for each
 * Session. It never feeds the chat reducer, sends anything or resolves detail
 * references; it only replaces a blank list while a reopened Session's fresh,
 * verified history is loading.
 */
export class RecentTranscripts<T> {
  private readonly rows = new Map<string, readonly T[]>();
  constructor(private readonly limit = 8) {}

  remember(sessionId: string, rows: readonly T[]): void {
    this.rows.delete(sessionId);
    if (!rows.length) return;
    this.rows.set(sessionId, rows);
    while (this.rows.size > this.limit) this.rows.delete(this.rows.keys().next().value!);
  }

  recall(sessionId: string): readonly T[] | undefined {
    return this.rows.get(sessionId);
  }
}

/** The rows to draw: the fresh transcript, or the remembered one while it is still loading. */
export function transcriptPreview<T>(
  loading: boolean,
  rows: readonly T[],
  remembered: readonly T[] | undefined,
): { rows: readonly T[]; stale: boolean } {
  return loading && !rows.length && remembered?.length
    ? { rows: remembered, stale: true }
    : { rows, stale: false };
}
