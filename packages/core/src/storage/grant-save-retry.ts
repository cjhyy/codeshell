const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 60_000;

/** What a log may say about a failed grant read, write or refresh. Never the grant itself. */
export function grantFailure(error: unknown): Record<string, unknown> {
  const { name, message, code, status } = (error ?? {}) as Record<string, unknown>;
  return {
    ...(typeof name === "string" ? { error: name } : {}),
    ...(typeof code === "string" ? { code } : {}),
    ...(typeof status === "number" ? { status } : {}),
    ...(typeof message === "string" ? { reason: message.slice(0, 200) } : {}),
  };
}

/**
 * Keeps a rotated grant usable when it cannot be written. The server has already
 * spent the previous token, so dropping the new one would sign the owner out:
 * the holder goes on with it in memory while the write is repeated.
 */
export class GrantSaveRetry {
  private failures = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    /** Writes the grant now in memory through {@link keep}. */
    private readonly write: () => Promise<unknown>,
    private readonly report: (event: string, detail: Record<string, unknown>) => void,
  ) {}

  /** True while the newest grant exists only in memory. */
  get pending(): boolean {
    return this.failures > 0;
  }

  /** Run one write. Its failure is scheduled again unless `current` says the grant was replaced. */
  async keep(save: () => void | Promise<void>, current?: () => void): Promise<void> {
    try {
      await save();
    } catch (error) {
      current?.();
      this.failures++;
      this.report("save_failed", { failures: this.failures, ...grantFailure(error) });
      clearTimeout(this.timer);
      const delay = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.min(this.failures - 1, 6));
      this.timer = setTimeout(() => void this.flush(), delay);
      this.timer.unref?.();
      return;
    }
    this.saved();
  }

  /** The grant in memory reached the disk, by this or any other write. */
  saved(): void {
    if (this.pending) this.report("save_recovered", { failures: this.failures });
    this.drop();
  }

  /** The grant is retired; nothing may write it back. */
  drop(): void {
    clearTimeout(this.timer);
    this.failures = 0;
  }

  /** Try a pending write now instead of waiting for its delay. */
  async flush(): Promise<void> {
    if (!this.pending) return;
    clearTimeout(this.timer);
    // A failed write has already been scheduled again; a replaced grant needs none.
    await this.write().catch(() => {});
  }
}
