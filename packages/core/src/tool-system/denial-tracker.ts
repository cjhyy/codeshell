// ─── Denial Tracker — rate limit repeated denials ────────────────

interface DenialRecord {
  count: number;
  firstAt: number;
  lastAt: number;
}

export class DenialTracker {
  private denials = new Map<string, DenialRecord>();
  private readonly periodMs: number;
  private readonly maxDenials: number;

  constructor(opts?: { periodMs?: number; maxDenials?: number }) {
    this.periodMs = opts?.periodMs ?? 60 * 60 * 1000; // 1 hour
    this.maxDenials = opts?.maxDenials ?? 5;
  }

  record(toolName: string): void {
    const now = Date.now();
    const existing = this.denials.get(toolName);
    if (existing && now - existing.firstAt < this.periodMs) {
      existing.count++;
      existing.lastAt = now;
    } else {
      this.denials.set(toolName, { count: 1, firstAt: now, lastAt: now });
    }
  }

  recordSuccess(toolName: string): void {
    this.denials.delete(toolName);
  }

  shouldWarn(toolName: string): boolean {
    const record = this.denials.get(toolName);
    if (!record) return false;
    if (Date.now() - record.firstAt > this.periodMs) {
      this.denials.delete(toolName);
      return false;
    }
    return record.count >= this.maxDenials;
  }

  getWarningMessage(toolName: string): string {
    const record = this.denials.get(toolName);
    if (!record) return "";
    return (
      `Tool "${toolName}" has been denied ${record.count} times in the last hour. ` +
      `Please stop attempting this tool and try an alternative approach.`
    );
  }

  clear(): void {
    this.denials.clear();
  }
}
