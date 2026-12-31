import type { CronStore } from "./store.js";
import { CronOwnerUnverifiedError, type CronStoreOwner } from "./store-owner.js";
import { logger } from "../logging/logger.js";
import type { CronJob } from "./scheduler.js";

export interface SharedCronOptions {
  host?: "desktop" | "serve" | "tui";
  tuiCwd?: string;
  onElected?: () => void;
  accepts?: (job: Readonly<CronJob>) => boolean;
}

/** One timer owner per store, or per project for directory-scoped terminals. Followers notice replacement
 * owners and the active clock reconciles definitions written by other hosts. */
export class SharedCronClock {
  readonly owner: CronStoreOwner;
  active = false;
  private readonly preferred?: CronStoreOwner;
  private readonly higher: CronStoreOwner[] = [];
  private revision?: string;
  private reported?: string;
  private timer?: NodeJS.Timeout;
  private closed = false;
  constructor(
    private readonly store: CronStore,
    private readonly reconcile: (newOwner: boolean) => void,
    private readonly revoke: (lost: boolean) => void,
    host?: SharedCronOptions["host"],
    tuiCwd?: string,
  ) {
    this.owner = store.schedulerOwner(
      () => {
        this.active = false;
        this.revoke(true);
      },
      host === "tui" && tuiCwd ? { tuiCwd } : undefined,
    );
    if (host === "desktop" || host === "serve") {
      this.preferred = store.schedulerOwner(() => this.stepDown(), host);
    }
    if (host === "tui" || host === "serve")
      this.higher.push(store.schedulerOwner(() => {}, "desktop"));
    if (host === "tui") this.higher.push(store.schedulerOwner(() => {}, "serve"));
  }
  private stepDown() {
    if (this.active) {
      this.active = false;
      this.revoke(false);
    }
    this.owner.close();
  }
  /** Keeps asking every second, so a store that cannot be read yet is picked up later. */
  start() {
    this.timer = setInterval(() => this.poll(), 1000);
    this.timer.unref();
    this.poll();
  }
  private poll() {
    let failure: string | undefined;
    try {
      this.refresh();
    } catch (error) {
      failure = String(error);
      // A file can stay unreadable for hours; report each distinct failure once.
      if (failure !== this.reported)
        logger.warn("cron_scheduler.refresh_failed", { error: failure });
    }
    this.reported = failure;
  }
  /** Throws while the definitions cannot be loaded, or nobody can tell who owns the clock. */
  refresh() {
    if (this.closed) return;
    let yields: boolean;
    try {
      yields =
        this.higher.some((role) => role.present()) ||
        (!!this.preferred && !this.preferred.acquire());
    } catch (error) {
      if (error instanceof CronOwnerUnverifiedError) this.stepDown();
      throw error;
    }
    if (yields) {
      this.stepDown();
      return;
    }
    if (!this.owner.acquire()) return;
    const first = !this.active;
    const revision = this.store.schedulerRevision();
    if (!first && revision === this.revision) return;
    this.active = true;
    try {
      this.reconcile(first);
      this.revision = revision;
    } catch (error) {
      // Definitions that cannot be read were not deleted. An active clock keeps its
      // timers and running jobs; every fire still re-reads the store before it starts.
      if (first) {
        this.active = false;
        this.revoke(false);
        this.owner.close();
      }
      throw error;
    }
  }
  close(drained?: Promise<void>) {
    this.closed = true;
    clearInterval(this.timer);
    this.active = false;
    this.preferred?.close();
    if (drained) void drained.then(() => this.owner.close());
    else this.owner.close();
  }
}
