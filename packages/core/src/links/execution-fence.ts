/** Process-local admissions for Link actions, including provider calls delegated by IPC. */
export class LinkExecutionFence {
  private readonly active = new Map<string, Set<Promise<void>>>();
  private readonly retiring = new Set<string>();

  admit(id: string): (() => void) | undefined {
    if (this.retiring.has(id)) return undefined;
    const calls = this.active.get(id) ?? new Set<Promise<void>>();
    this.active.set(id, calls);
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    calls.add(promise);
    return () => {
      calls.delete(promise);
      if (!calls.size && this.active.get(id) === calls) this.active.delete(id);
      resolve();
    };
  }

  async exclusive<T>(
    ids: readonly string[],
    work: (drained: Promise<void>) => Promise<T>,
  ): Promise<T> {
    const selected = [...new Set(ids)];
    if (selected.some((id) => this.retiring.has(id)))
      throw new Error("Link cleanup is already running");
    for (const id of selected) this.retiring.add(id);
    const drained = Promise.all(selected.flatMap((id) => [...(this.active.get(id) ?? [])])).then(
      () => undefined,
    );
    try {
      return await work(drained);
    } finally {
      for (const id of selected) this.retiring.delete(id);
    }
  }
}

export const linkExecutionFence = new LinkExecutionFence();
