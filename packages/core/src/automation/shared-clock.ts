import type { CronStore } from "./store.js";
import type { CronStoreOwner } from "./store-owner.js";
import { logger } from "../logging/logger.js";
import type { CronJob } from "./scheduler.js";

export interface SharedCronOptions {
  host?: "desktop" | "serve" | "tui";
  onElected?: () => void;
  accepts?: (job: Readonly<CronJob>) => boolean;
}

/** One timer owner per physical definition store. Followers notice replacement
 * owners and the active clock reconciles definitions written by other hosts. */
export class SharedCronClock {
  readonly owner: CronStoreOwner;
  active = false;
  private readonly preferred?: CronStoreOwner;
  private readonly higher: CronStoreOwner[] = [];
  private revision?: string;
  private timer?: NodeJS.Timeout;
  private closed = false;
  constructor(
    private readonly store: CronStore,
    private readonly reconcile: (newOwner: boolean) => void,
    private readonly revoke: (lost: boolean) => void,
    host?: SharedCronOptions["host"],
  ) {
    this.owner = store.schedulerOwner(() => {
      this.active = false;
      this.revoke(true);
    });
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
  start() {
    this.tick();
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        logger.warn("cron_scheduler.refresh_failed", { error: String(error) });
      }
    }, 1000);
    this.timer.unref();
  }
  private tick() {
    if (this.closed) return;
    if (
      this.higher.some((role) => role.present()) ||
      (this.preferred && !this.preferred.acquire())
    ) {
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
      this.active = false;
      this.revoke(true);
      this.owner.close();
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
