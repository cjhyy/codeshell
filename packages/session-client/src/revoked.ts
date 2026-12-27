/**
 * Sessions the Host refused. An answer that names one again gives it back, but
 * only if it was asked for after the refusal: take `mark` before the request.
 */
export class RevokedSessions {
  private readonly refused = new Set<string>();
  // Kept once the Session is back, so an even older answer still stays out.
  private readonly last = new Map<string, number>();
  private count = 0;

  get mark() {
    return this.count;
  }
  has(id: string) {
    return this.refused.has(id);
  }
  add(id: string) {
    this.refused.add(id);
    this.last.set(id, ++this.count);
  }
  /** False when the last refusal is newer than the request. */
  readmit(id: string, mark: number) {
    if ((this.last.get(id) ?? 0) > mark) return false;
    this.refused.delete(id);
    return true;
  }
  clear() {
    this.refused.clear();
    this.last.clear();
  }
}
