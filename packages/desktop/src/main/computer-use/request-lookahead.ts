const MAX_BACKLOG = 64;

/**
 * The client's requests in order, one at a time, with a look ahead while the
 * current one waits for a person. That wait can take minutes, and the client
 * may take the request back in the meantime: running it after a late "allow"
 * would act on something the caller already gave up on.
 */
export class RequestLookahead<T> {
  private readonly backlog: IteratorResult<T>[] = [];
  private pending?: Promise<IteratorResult<T>>;

  constructor(private readonly source: AsyncGenerator<T>) {}

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    for (;;) {
      const next = this.backlog.shift() ?? (await this.read());
      if (next.done) return;
      yield next.value;
    }
  }

  /** Report what arrives until `settled`; undefined means the client is gone.
   * Everything stays queued for its own turn. */
  async watch(settled: Promise<unknown>, onArrival: (item: T | undefined) => void): Promise<void> {
    const stop = settled.then(
      () => undefined,
      () => undefined,
    );
    while (this.backlog.length < MAX_BACKLOG) {
      const reading = (this.pending ??= this.source.next());
      const next = await Promise.race([stop, reading]);
      if (!next) return;
      this.pending = undefined;
      this.backlog.push(next);
      onArrival(next.done ? undefined : next.value);
      if (next.done) return;
    }
  }

  private read(): Promise<IteratorResult<T>> {
    const reading = this.pending ?? this.source.next();
    this.pending = undefined;
    return reading;
  }
}
