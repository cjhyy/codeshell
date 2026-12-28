const MAX_WAITING = 64;

/** A call set aside, and its Session's later ones. */
interface Parked<T> {
  session: string;
  /** Its Session's reads do not wait for it. */
  readsPass: boolean;
  held: T[];
}

/**
 * The client's requests, taken one at a time but read as they arrive. A call
 * that waits for a person is parked: the later calls of its own Session stay
 * behind it, everyone else's go on. Reading ahead also lets the client take a
 * request back while it waits; one that ran later would act on something its
 * caller already gave up on.
 */
export class RequestQueue<T> {
  private readonly ready: T[] = [];
  private readonly parked = new Set<Parked<T>>();
  private ended = false;
  private wake?: () => void;
  private room?: () => void;

  /** `onArrival` hears each request before it is queued; undefined means the client is gone. */
  constructor(source: AsyncIterable<T>, onArrival: (item: T | undefined) => void) {
    void this.read(source, onArrival)
      .catch(() => {})
      .then(() => {
        this.ended = true;
        onArrival(undefined);
        this.wake?.();
      });
  }

  /** The next request; undefined once the client is gone and nothing waits. */
  async next(): Promise<T | undefined> {
    while (!this.ready.length) {
      if (this.ended && !this.parked.size) return undefined;
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
    const item = this.ready.shift();
    this.room?.();
    return item;
  }

  /** Set the current call aside until `resumed` names what to run in its place, if anything. */
  park(session: string, resumed: Promise<T | undefined>, readsPass: boolean): void {
    const parked: Parked<T> = { session, readsPass, held: [] };
    this.parked.add(parked);
    void resumed
      .catch(() => undefined)
      .then((item) => {
        this.parked.delete(parked);
        this.ready.unshift(...(item === undefined ? [] : [item]), ...parked.held);
        this.wake?.();
      });
  }

  /** Keep a call behind its own Session's parked one. False when it may go on. */
  hold(session: string, item: T, read: boolean): boolean {
    for (const parked of this.parked) {
      if (parked.session !== session || (read && parked.readsPass)) continue;
      parked.held.push(item);
      return true;
    }
    return false;
  }

  /** Remove the waiting requests that match, and return them. */
  drop(matches: (item: T) => boolean): T[] {
    const gone: T[] = [];
    for (const list of [this.ready, ...[...this.parked].map(({ held }) => held)])
      for (let index = list.length; index--; )
        if (matches(list[index]!)) gone.push(...list.splice(index, 1));
    if (gone.length) this.room?.();
    return gone;
  }

  private async read(source: AsyncIterable<T>, onArrival: (item: T) => void): Promise<void> {
    for await (const item of source) {
      onArrival(item);
      this.ready.push(item);
      this.wake?.();
      while (this.waiting() >= MAX_WAITING)
        await new Promise<void>((resolve) => (this.room = resolve));
    }
  }

  private waiting(): number {
    let count = this.ready.length;
    for (const { held } of this.parked) count += held.length;
    return count;
  }
}
