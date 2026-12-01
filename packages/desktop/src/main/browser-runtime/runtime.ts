/**
 * Desktop Browser Runtime.
 *
 * Leases bind an owner to one in-app target and its storage profile.
 * Scheduled jobs have their own persistent partition. Interactive calls can
 * also address an existing panel tab through its owning session.
 */

import { ConfiguredBrowserRuntime } from "./configured-runtime.js";
export type {
  BrowserRuntimeVisibility,
  BrowserRuntimeAcquireOptions,
  BrowserRuntimeLike,
  BrowserRuntimeLease,
} from "./configured-runtime.js";
import type { BackgroundBrowserLease } from "../browser-driver/background-runtime.js";
import type { BrowserRuntimeBackend, BrowserRuntimeBackendPreference } from "./backend.js";
import { InAppBrowserBackend, inAppBrowserBackend } from "./in-app-browser-backend.js";
export { browserRuntimePartition } from "./profile.js";

export interface RuntimeTargetPool {
  acquire(options: {
    ownerId: string;
    partition: string;
    initialUrl?: string;
    title?: string;
  }): BackgroundBrowserLease;
  close(ownerId: string): void;
  closeAll(): void;
  cancelPending?(ownerId: string): void;
  beginRun?(ownerId: string): void;
}

export interface DesktopBrowserRuntimeOptions {
  /** Test seam; production uses the main-process in-app target pool. */
  targetPool?: RuntimeTargetPool;
  /** Test seam for resolving the in-app partition used by targetPool. */
  inAppPartitionForProfile?: (profileId: string) => string | null;
  /** Injectable backends for the in-app target. */
  backends?: BrowserRuntimeBackend[];
  /** Default is in-app. "auto" is opt-in fallback behavior. */
  backendPreference?: BrowserRuntimeBackendPreference;
}

export class DesktopBrowserRuntime extends ConfiguredBrowserRuntime {
  constructor(options: DesktopBrowserRuntimeOptions = {}) {
    if (options.targetPool && options.backends) {
      throw new Error("provide targetPool or backends, not both");
    }
    const backends = options.targetPool
      ? [
          new InAppBrowserBackend({
            targetPool: options.targetPool,
            partitionForProfile: options.inAppPartitionForProfile,
          }),
        ]
      : (options.backends ?? [inAppBrowserBackend]);
    super(backends, options.backendPreference ?? "in-app");
  }
}

export const browserRuntime = new DesktopBrowserRuntime();
