const MINUTE = 60_000;

/**
 * Advisory, process-local index. Bucket by start time, not the configured
 * retention period, so a policy change doesn't invalidate the keys. A hit only
 * schedules a fresh read, never authorizes deletion.
 */
export class TraceRetentionIndex {
  private buckets = new Map<number, Set<string>>();
  private entries = 0;

  track(file: string, startedAt: number) {
    // A large or malformed store can always fall back to the rolling sweep.
    if (!Number.isFinite(startedAt) || this.entries >= 100_000) return;
    const minute = Math.floor(startedAt / MINUTE);
    let files = this.buckets.get(minute);
    if (!files) this.buckets.set(minute, (files = new Set()));
    if (!files.has(file)) {
      files.add(file);
      this.entries++;
    }
  }

  due(cutoff: number, limit: number): string[] {
    const files: string[] = [];
    // Skip the partial minute. The sweep and all API reads still apply the
    // exact cutoff, and later checks can pick up this bucket in one go.
    const current = Math.floor(cutoff / MINUTE);
    for (const [minute, bucket] of this.buckets) {
      if (minute >= current) continue;
      for (const file of bucket) {
        bucket.delete(file);
        this.entries--;
        files.push(file);
        if (files.length === limit) break;
      }
      if (!bucket.size) this.buckets.delete(minute);
      if (files.length === limit) break;
    }
    return files;
  }
}
