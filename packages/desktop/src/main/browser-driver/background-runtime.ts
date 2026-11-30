/**
 * BackgroundBrowserRuntime — legacy-named low-level pool of runtime-owned hidden
 * Electron BrowserWindows.
 *
 * This is not the product-level Browser Runtime and it never selects a visible
 * BrowserPanel tab. `browser-runtime/runtime.ts` owns agent session/profile
 * semantics and uses this class only as its initial Electron target backend.
 * The legacy public name remains temporarily for compatibility with focused
 * driver tests and the smoke script.
 *
 * Design constraints:
 * - lazy: acquiring a lease does not start Chromium; the first browser call does
 * - isolated: every owner gets a persistent partition supplied by the caller
 * - serial: one CDP action at a time per target, preserving snapshot ref maps
 * - bounded: a small target cap plus idle eviction prevents renderer leaks
 * - fail-closed: domain policy and sensitive literal input are enforced here
 * - inspectable: a hidden target can be revealed for a human takeover
 */

import type {
  BrowserBridge,
  BrowserContent,
  BrowserExtract,
  BrowserImageData,
  BrowserInspectResult,
  BrowserResult,
  BrowserSnapshot,
  BrowserTab,
} from "@cjhyy/code-shell-core";
import type { WebContents } from "electron";
import { randomUUID } from "node:crypto";
import type { BrowserConfirmation } from "../../shared/browser-confirmation.js";
import {
  openBrowserHost,
  type BrowserHostHandle,
  type BrowserHostOpenOptions,
} from "../browser-host/index.js";
import { acquireElectronBrowser, releaseElectronBrowser, driverFor } from "./electron-cdp.js";
import { loadBrowserAutomationPolicy } from "./load-policy.js";
import {
  browserHostHooks,
  confirmBrowserAction,
  sessionIdForRuntimeOwner,
} from "../browser-runtime/host-hooks.js";
import {
  describeSensitiveAction,
  isDomainAllowed,
  isSensitiveAction,
  SENSITIVE_WORDS,
  UNCONFIRMED_ACTION_DETAIL,
  withConfirmationNote,
  type BrowserAutomationPolicy,
} from "./policy.js";

const DEFAULT_IDLE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_TARGETS = 3;
const BACKGROUND_TAB_ID = "background";
const DEFAULT_CONTINUITY_TTL_MS = 60 * 60 * 1000;
const DEFAULT_MAX_REMEMBERED_TARGETS = 128;

interface TargetContinuity {
  partition: string;
  tabId: string;
  url: string;
  title: string;
  reason: "idle" | "capacity" | "closed";
  /** A user close from an earlier run; explicit navigation may reopen it. */
  reopenable?: boolean;
  expiresAt: number;
}

type BrowserDriver = BrowserBridge & {
  dispose?: () => void;
  cancelPendingActions?: () => void;
};

export interface BackgroundBrowserAcquireOptions {
  /** Stable task/session identity. Re-acquiring the same owner reuses its target. */
  ownerId: string;
  /** Persistent Electron partition, e.g. persist:browser:automation:<job>. */
  partition: string;
  /** Initial page. Defaults to about:blank and remains lazy until first use. */
  initialUrl?: string;
  /** Window title used if the target is revealed for a human takeover. */
  title?: string;
}

export interface BackgroundBrowserLease {
  readonly bridge: BrowserBridge;
  /** Reveal the exact target (same DOM/session/ref state) for human intervention. */
  show(): Promise<void>;
  hide(): void;
  /** Release this run's ownership. Idempotent; target is evicted after the idle TTL. */
  release(): void;
}

export interface BackgroundBrowserRuntimeLike {
  acquire(options: BackgroundBrowserAcquireOptions): BackgroundBrowserLease;
}

interface BackgroundTarget {
  host: BrowserHostHandle;
  driver: BrowserDriver;
}

interface RuntimeEntry {
  ownerId: string;
  partition: string;
  initialUrl: string;
  title: string;
  leases: number;
  tabId: string;
  lastUrl: string;
  lastTitle: string;
  recovery?: TargetContinuity["reason"];
  /**
   * Set when a later run begins after the user closed this target. Until then
   * the close stops every browser action, including explicit navigation.
   */
  reopenable?: boolean;
  pendingOperations: number;
  lastUsedAt: number;
  target?: BackgroundTarget;
  opening?: Promise<BackgroundTarget>;
  idleTimer?: ReturnType<typeof setTimeout>;
  disposed?: boolean;
  controlPaused?: boolean;
  /** Invalidates queued requests when the user takes control. */
  controlEpoch: number;
  /**
   * Rebuilt on snapshot: high-consequence refs, with the control's name. They
   * are confirmed with the user, or need the target shown when no one can be asked.
   */
  interactiveOnlyRefs: Map<string, string>;
  /** Promise-chain mutex. Rejections are swallowed only in the stored tail. */
  tail: Promise<void>;
}

interface BackgroundBrowserRuntimeDeps {
  openHost: (options: BrowserHostOpenOptions) => Promise<BrowserHostHandle>;
  createDriver: (webContents: WebContents) => BrowserDriver | Promise<BrowserDriver>;
  resumeDriver: (webContents: WebContents) => BrowserDriver | Promise<BrowserDriver>;
  detach: (webContents: WebContents) => void;
  policy: () => BrowserAutomationPolicy;
  now: () => number;
  /**
   * Ask the owner's user to confirm one high-consequence action. Absent, or
   * for an owner with no one to ask (unattended work), the action is refused
   * and the page held for a human, as before.
   */
  approve?: (ownerId: string, confirmation: BrowserConfirmation) => Promise<boolean> | undefined;
}

export interface BackgroundBrowserRuntimeOptions {
  idleTtlMs?: number;
  maxTargets?: number;
  /** Bounded metadata only; these do not retain Chromium targets or DOM refs. */
  continuityTtlMs?: number;
  maxRememberedTargets?: number;
  /** Test seams; production callers should omit. */
  deps?: Partial<BackgroundBrowserRuntimeDeps>;
}

export function backgroundBrowserPartition(ownerId: string): string {
  const safe = ownerId.replace(/[^a-zA-Z0-9_:.@-]/g, "_").slice(0, 160);
  return `persist:browser:automation:${safe || "anonymous"}`;
}

export class BackgroundBrowserRuntime implements BackgroundBrowserRuntimeLike {
  private readonly entries = new Map<string, RuntimeEntry>();
  private readonly continuity = new Map<string, TargetContinuity>();
  private readonly continuityTtlMs: number;
  private readonly maxRememberedTargets: number;
  private readonly idleTtlMs: number;
  private readonly maxTargets: number;
  private readonly deps: BackgroundBrowserRuntimeDeps;

  constructor(options: BackgroundBrowserRuntimeOptions = {}) {
    this.idleTtlMs = positiveFiniteOr(options.idleTtlMs, DEFAULT_IDLE_TTL_MS);
    this.continuityTtlMs = positiveFiniteOr(options.continuityTtlMs, DEFAULT_CONTINUITY_TTL_MS);
    this.maxRememberedTargets = Math.max(
      1,
      Math.floor(positiveFiniteOr(options.maxRememberedTargets, DEFAULT_MAX_REMEMBERED_TARGETS)),
    );
    this.maxTargets = Math.max(
      1,
      Math.floor(positiveFiniteOr(options.maxTargets, DEFAULT_MAX_TARGETS)),
    );
    this.deps = {
      openHost: openBrowserHost,
      createDriver: driverFor,
      resumeDriver: acquireElectronBrowser,
      detach: releaseElectronBrowser,
      policy: loadBrowserAutomationPolicy,
      now: Date.now,
      ...options.deps,
    };
  }

  acquire(options: BackgroundBrowserAcquireOptions): BackgroundBrowserLease {
    const ownerId = options.ownerId.trim();
    const partition = options.partition.trim();
    if (!ownerId) throw new Error("background browser ownerId is required");
    if (!partition) throw new Error("background browser partition is required");

    this.pruneContinuity();
    const remembered = this.continuity.get(ownerId);
    if (remembered && remembered.partition !== partition) {
      throw new Error(`background browser owner ${ownerId} is already bound to another partition`);
    }
    let entry = this.entries.get(ownerId);
    if (entry && entry.partition !== partition) {
      throw new Error(`background browser owner ${ownerId} is already bound to another partition`);
    }
    if (!entry) {
      entry = {
        ownerId,
        partition,
        initialUrl: options.initialUrl?.trim() || "about:blank",
        title: options.title?.trim() || "CodeShell 后台浏览器",
        leases: 0,
        tabId: remembered?.tabId ?? `task-tab-${randomUUID()}`,
        lastUrl: remembered?.url ?? options.initialUrl?.trim() ?? "about:blank",
        lastTitle: remembered?.title ?? "",
        recovery: remembered?.reason,
        reopenable: remembered?.reopenable,
        pendingOperations: 0,
        controlEpoch: 0,
        lastUsedAt: this.deps.now(),
        interactiveOnlyRefs: new Map(),
        tail: Promise.resolve(),
      };
      this.entries.set(ownerId, entry);
      this.continuity.delete(ownerId);
    }

    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.leases += 1;
    entry.lastUsedAt = this.deps.now();

    let released = false;
    const bridge = this.bridgeFor(entry, () => !released);
    return {
      bridge,
      show: async () => {
        if (released) throw new Error("background browser lease has been released");
        // Cancel in-flight waits before waiting for the operation queue.
        this.pauseTarget(entry!);
        const target = await this.enqueue(entry!, () => this.ensureTarget(entry!));
        this.revealTargetForHuman(target);
      },
      hide: () => {
        if (!released) entry?.target?.host.hide();
      },
      release: () => {
        if (released) return;
        released = true;
        this.releaseEntry(entry!);
      },
    };
  }

  /** Immediately closes every hidden target. Used during app shutdown and tests. */
  closeAll(): void {
    for (const entry of [...this.entries.values()]) this.disposeEntry(entry);
    this.continuity.clear();
  }

  /** Immediately close one owner's target, for example when a session is deleted. */
  close(ownerId: string): void {
    this.continuity.delete(ownerId);
    const entry = this.entries.get(ownerId);
    if (entry) this.disposeEntry(entry);
  }

  /**
   * A new run (a new user request) begins for this owner. A target the user
   * closed during an earlier run may now be reopened by explicit navigation;
   * nothing a tool call does within the run that saw the close can lift it.
   */
  beginRun(ownerId: string): void {
    const entry = this.entries.get(ownerId);
    if (entry?.recovery === "closed") entry.reopenable = true;
    const remembered = this.continuity.get(ownerId);
    if (remembered?.reason === "closed") remembered.reopenable = true;
  }

  /**
   * The run that issued this owner's in-flight actions was stopped. Requests
   * still queued here and an action waiting inside the driver are abandoned
   * before they submit input; the target, its page and its control remain.
   */
  cancelPending(ownerId: string): void {
    const entry = this.entries.get(ownerId);
    if (!entry) return;
    entry.controlEpoch += 1;
    entry.target?.driver.cancelPendingActions?.();
  }

  /** Small observable surface for tests/diagnostics; never exposes cookies or page data. */
  stats(): { entries: number; liveTargets: number; leased: number } {
    const values = [...this.entries.values()];
    return {
      entries: values.length,
      liveTargets: values.filter((e) => e.target !== undefined).length,
      leased: values.reduce((sum, e) => sum + e.leases, 0),
    };
  }

  private bridgeFor(entry: RuntimeEntry, isActive: () => boolean): BrowserBridge {
    const checkLease = () => {
      if (!isActive()) throw new Error("background browser lease has been released");
      if (entry.disposed || this.entries.get(entry.ownerId) !== entry)
        throw new Error("background browser lease is no longer active");
    };
    const checkEpoch = (epoch: number) => {
      checkLease();
      if (entry.controlEpoch !== epoch)
        throw new Error("Browser control changed; this earlier request cannot resume or act.");
    };
    const checkControl = (epoch: number) => {
      checkEpoch(epoch);
      if (entry.controlPaused)
        throw new Error("Browser control is paused; explicitly resume after the user finishes.");
    };
    const queue = <T>(operation: (epoch: number) => Promise<T>) => {
      const epoch = entry.controlEpoch;
      return this.enqueue(entry, () => {
        checkEpoch(epoch);
        return operation(epoch);
      });
    };
    const use = <T>(
      operation: (target: BackgroundTarget, epoch: number) => Promise<T>,
      recover = false,
    ): Promise<T> =>
      queue(async (epoch) => {
        checkControl(epoch);
        const target = await this.ensureTarget(entry, recover);
        // The first connection does not yet have entry.target for takeover to
        // detach. Recheck after each wait so that request cannot execute later.
        checkControl(epoch);
        target.driver = await this.deps.createDriver(target.host.webContents);
        checkControl(epoch);
        entry.lastUsedAt = this.deps.now();
        try {
          return await operation(target, epoch);
        } finally {
          entry.lastUrl = safeCall(() => target.host.webContents.getURL()) ?? entry.lastUrl;
          entry.lastTitle = safeCall(() => target.host.webContents.getTitle()) ?? entry.lastTitle;
        }
      });

    const currentPage = (target: BackgroundTarget) => ({
      url: safeCall(() => target.host.webContents.getURL()) ?? "",
      title: safeCall(() => target.host.webContents.getTitle()) ?? undefined,
    });
    const allowed = (target: BackgroundTarget) => {
      const { url } = currentPage(target);
      return isInternalPage(url) || isDomainAllowed(url, this.deps.policy());
    };
    const deniedDetail = (target: BackgroundTarget) => {
      const { url } = currentPage(target);
      return `background browser domain not allowed by whitelist: ${hostOf(url)}`;
    };
    /**
     * A high-consequence step on the hidden tab. With someone to ask, ask: a
     * refusal leaves the page as it is. With no one to ask, hold the page for
     * a human. Returns the failure to report, or undefined once confirmed.
     */
    const unconfirmed = async (
      target: BackgroundTarget,
      epoch: number,
      request: { action: string; ref?: string },
      elementName: string | undefined,
      heldDetail: string,
    ): Promise<BrowserResult | undefined> => {
      const asking = this.deps.approve?.(
        entry.ownerId,
        describeSensitiveAction(request, elementName, currentPage(target).url),
      );
      if (!asking) {
        this.pauseTarget(entry, target);
        return { ok: false, detail: heldDetail };
      }
      const approved = await asking;
      // The user may have taken the page over, or stopped the run, meanwhile.
      checkControl(epoch);
      return approved
        ? undefined
        : {
            ok: false,
            code: "NEEDS_HUMAN",
            retryable: false,
            detail: UNCONFIRMED_ACTION_DETAIL,
          };
    };

    return {
      requestHumanTakeover: () =>
        safely<BrowserResult>(async () => {
          checkLease();
          this.pauseTarget(entry);
          const epoch = entry.controlEpoch;
          const target = await queue(() => this.ensureTarget(entry));
          checkEpoch(epoch);
          this.revealTargetForHuman(target);
          return { ok: true, code: "OK", detail: "Browser control released for the user." };
        }, failResult),
      resumeControl: () =>
        safely<BrowserResult>(
          () =>
            queue(async (epoch) => {
              const target = await this.ensureTarget(entry);
              checkEpoch(epoch);
              target.driver = await this.deps.resumeDriver(target.host.webContents);
              checkEpoch(epoch);
              entry.controlPaused = false;
              entry.interactiveOnlyRefs.clear();
              return {
                ok: true,
                code: "OK",
                detail: "Browser control resumed. Take a new snapshot.",
              };
            }),
          failResult,
        ),
      inspect: (options) =>
        safely<BrowserInspectResult>(
          () =>
            use(async (target) => {
              if (!allowed(target))
                return { ok: false, mode: options.mode, detail: deniedDetail(target) };
              return target.driver.inspect
                ? target.driver.inspect(options)
                : { ok: false, mode: options.mode, detail: "Browser inspection is unavailable" };
            }),
          (detail) => ({ ok: false, mode: options.mode, detail }),
        ),
      snapshot: () =>
        safely(
          () =>
            use(async ({ driver, ...target }) => {
              const full = { driver, ...target };
              if (!allowed(full)) {
                const page = currentPage(full);
                return {
                  ...page,
                  elements: [],
                  detail: deniedDetail(full),
                } satisfies BrowserSnapshot;
              }
              const snapshot = await driver.snapshot();
              entry.interactiveOnlyRefs = new Map(
                snapshot.elements
                  .filter(
                    (element) => element.sensitive === true || hasHighConsequenceName(element.name),
                  )
                  .map((element) => [element.ref, element.name ?? ""] as const),
              );
              if (snapshot.needsHuman) this.pauseTarget(entry, full);
              return snapshot;
            }),
          (detail) => ({ url: "", elements: [], detail }),
        ),
      click: (ref) =>
        safely(
          () =>
            use(async (target, epoch) => {
              if (!allowed(target)) return { ok: false, detail: deniedDetail(target) };
              const name = entry.interactiveOnlyRefs.get(ref);
              if (name === undefined) return target.driver.click(ref);
              const refused = await unconfirmed(
                target,
                epoch,
                { action: "click", ref },
                name,
                "high-consequence action requires an interactive browser session",
              );
              return refused ?? withConfirmationNote(await target.driver.click(ref));
            }),
          failResult,
        ),
      type: (ref, text) =>
        safely(
          () =>
            use(async (target, epoch) => {
              if (!allowed(target)) return { ok: false, detail: deniedDetail(target) };
              const name = entry.interactiveOnlyRefs.get(ref);
              if (name === undefined && !isSensitiveAction({ action: "type", ref, text }))
                return target.driver.type(ref, text);
              const refused = await unconfirmed(
                target,
                epoch,
                { action: "type", ref },
                name,
                "sensitive input requires an interactive browser session",
              );
              return refused ?? withConfirmationNote(await target.driver.type(ref, text));
            }),
          failResult,
        ),
      navigate: (url) =>
        safely(
          () =>
            use(async (target) => {
              if (!isInternalPage(url) && !isDomainAllowed(url, this.deps.policy())) {
                return {
                  ok: false,
                  detail: `background browser domain not allowed by whitelist: ${hostOf(url)}`,
                };
              }
              const result = await target.driver.navigate(url);
              if (result.ok) entry.interactiveOnlyRefs.clear();
              return result;
            }, true),
          failResult,
        ),
      scroll: (dir, amount) =>
        safely(
          () =>
            use(async (target) =>
              allowed(target)
                ? target.driver.scroll(dir, amount)
                : { ok: false, detail: deniedDetail(target) },
            ),
          failResult,
        ),
      readContent: (options) =>
        safely(
          () =>
            use(async (target) => {
              if (allowed(target)) return target.driver.readContent(options);
              const page = currentPage(target);
              return {
                ok: false,
                ...page,
                text: "",
                detail: deniedDetail(target),
              } satisfies BrowserContent;
            }),
          (detail) => ({ ok: false, url: "", text: "", detail }),
        ),
      extractLinks: () =>
        safely(
          () =>
            use(async (target) => {
              if (allowed(target)) return target.driver.extractLinks();
              const page = currentPage(target);
              return {
                ok: false,
                ...page,
                links: [],
                images: [],
                videos: [],
                detail: deniedDetail(target),
              } satisfies BrowserExtract;
            }),
          (detail) => ({
            ok: false,
            url: "",
            links: [],
            images: [],
            videos: [],
            detail,
          }),
        ),
      waitForLoad: (timeoutMs, condition) =>
        safely(
          () =>
            use(async (target) =>
              allowed(target)
                ? target.driver.waitForLoad(timeoutMs, condition)
                : { ok: false, detail: deniedDetail(target) },
            ),
          failResult,
        ),
      hover: (ref) =>
        safely(
          () =>
            use(async (target) =>
              allowed(target)
                ? target.driver.hover(ref)
                : { ok: false, detail: deniedDetail(target) },
            ),
          failResult,
        ),
      selectOption: (ref, value) =>
        safely(
          () =>
            use(async (target) =>
              allowed(target)
                ? target.driver.selectOption(ref, value)
                : { ok: false, detail: deniedDetail(target) },
            ),
          failResult,
        ),
      pressKey: (key, ref) =>
        safely(
          () =>
            use(async (target, epoch) => {
              if (!allowed(target)) return { ok: false, detail: deniedDetail(target) };
              const name = ref ? entry.interactiveOnlyRefs.get(ref) : undefined;
              if (name === undefined) return target.driver.pressKey(key, ref);
              const refused = await unconfirmed(
                target,
                epoch,
                { action: "pressKey", ref },
                name,
                "sensitive input requires an interactive browser session",
              );
              return refused ?? withConfirmationNote(await target.driver.pressKey(key, ref));
            }),
          failResult,
        ),
      fetchImages: (refs) =>
        safely(
          () =>
            use(async (target) =>
              allowed(target)
                ? target.driver.fetchImages(refs)
                : refs.map(
                    (ref) =>
                      ({
                        ok: false,
                        ref,
                        detail: deniedDetail(target),
                      }) satisfies BrowserImageData,
                  ),
            ),
          (detail) => refs.map((ref) => ({ ok: false, ref, detail })),
        ),
      screenshot: (ref) =>
        safely(
          () =>
            use(async (target) =>
              allowed(target)
                ? target.driver.screenshot(ref)
                : { ok: false, detail: deniedDetail(target) },
            ),
          failImage,
        ),
      listTabs: () =>
        safely(
          () =>
            queue<BrowserTab[]>(async () => {
              if (!entry.target && entry.recovery) {
                return [
                  {
                    tabId: entry.tabId,
                    url: entry.lastUrl,
                    title: entry.lastTitle,
                    active: false,
                    status: "closed",
                  },
                ];
              }
              const target = await this.ensureTarget(entry);
              const page = currentPage(target);
              return [
                {
                  tabId: entry.tabId,
                  url: page.url,
                  title: page.title ?? "",
                  active: true,
                  status: "open",
                },
              ];
            }),
          () => [],
        ),
      switchTab: (tabId) =>
        safely(
          () =>
            queue<BrowserResult>(async () => {
              // Never create a target just to reject an unrelated/stale handle.
              if (tabId !== entry.tabId && tabId !== BACKGROUND_TAB_ID) {
                return {
                  ok: false,
                  code: "FAILED",
                  retryable: false,
                  detail: `tab ${tabId} is not owned by this task. Use browser_act with action "list_tabs" for this task's current handle; do not retry the old ID.`,
                };
              }
              await this.ensureTarget(entry);
              return { ok: true, code: "OK" };
            }),
          failResult,
        ),
    };
  }

  private pauseTarget(entry: RuntimeEntry, target = entry.target): void {
    // A failed takeover of a closed page must not pause its future replacement.
    // An opening target still needs immediate cancellation before its queue is
    // drained, including when explicit navigation is recreating a closed page.
    if (!entry.target && !entry.opening && entry.recovery) {
      throw new Error(recoveryDetail(entry));
    }
    entry.controlEpoch += 1;
    entry.controlPaused = true;
    entry.interactiveOnlyRefs.clear();
    if (target) this.revealTargetForHuman(target);
  }

  private revealTargetForHuman(target: BackgroundTarget): void {
    this.deps.detach(target.host.webContents);
    target.driver.dispose?.();
    target.host.show();
  }

  private async ensureTarget(entry: RuntimeEntry, recover = false): Promise<BackgroundTarget> {
    if (entry.disposed || this.entries.get(entry.ownerId) !== entry) {
      throw new Error("background browser lease is no longer active");
    }
    if (entry.target) return entry.target;
    if (entry.opening) return entry.opening;
    // Closing the window is the user's stop. Only idle/capacity reclamation can
    // be undone by navigation within the same run.
    if (entry.recovery && (!recover || (entry.recovery === "closed" && !entry.reopenable))) {
      throw new Error(recoveryDetail(entry));
    }
    this.makeTargetCapacity(entry);

    const opening = this.deps
      .openHost({
        kind: "window",
        url: entry.recovery ? "about:blank" : entry.initialUrl,
        partition: entry.partition,
        title: entry.title,
        show: false,
        backgroundThrottling: false,
      })
      .then(async (host) => {
        if (entry.disposed || this.entries.get(entry.ownerId) !== entry) {
          host.close();
          throw new Error("background browser lease was released while opening");
        }
        let driver: BrowserDriver;
        try {
          driver = await this.deps.createDriver(host.webContents);
        } catch (error) {
          host.close();
          throw error;
        }
        if (entry.disposed) {
          this.deps.detach(host.webContents);
          host.close();
          throw new Error("Browser target was released while connecting");
        }
        const target = { host, driver };
        entry.target = target;
        entry.opening = undefined;
        entry.recovery = undefined;
        entry.reopenable = undefined;
        host.onClosed(() => {
          if (entry.target?.host === host) {
            this.deps.detach(host.webContents);
            entry.target = undefined;
            entry.recovery = "closed";
            entry.reopenable = false;
            // The old page's human takeover ends with that page. Only explicit
            // navigation in a later run may reopen it; queued actions and resumes
            // still belong to the closed target and must not regain control.
            entry.controlEpoch += 1;
            entry.controlPaused = false;
            entry.interactiveOnlyRefs.clear();
          }
        });
        return target;
      })
      .catch((error) => {
        entry.opening = undefined;
        throw error;
      });
    entry.opening = opening;
    return opening;
  }

  private enqueue<T>(entry: RuntimeEntry, operation: () => Promise<T>): Promise<T> {
    entry.pendingOperations += 1;
    const guarded = () => {
      if (entry.disposed || this.entries.get(entry.ownerId) !== entry)
        throw new Error("background browser lease is no longer active");
      return operation();
    };
    const result = entry.tail.then(guarded, guarded).finally(() => {
      entry.pendingOperations -= 1;
    });
    entry.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private releaseEntry(entry: RuntimeEntry): void {
    entry.leases = Math.max(0, entry.leases - 1);
    entry.lastUsedAt = this.deps.now();
    this.scheduleIdleEviction(entry);
  }

  private scheduleIdleEviction(entry: RuntimeEntry): void {
    if (this.entries.get(entry.ownerId) !== entry || entry.leases > 0 || entry.idleTimer) {
      return;
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (entry.leases > 0) return;
      if (entry.pendingOperations > 0) {
        this.scheduleIdleEviction(entry);
        return;
      }
      // A revealed target is under human control. Keep it alive (and keep its
      // DOM/session/ref state intact) until the user hides/closes it.
      if (entry.target?.host.isVisible()) {
        entry.lastUsedAt = this.deps.now();
        this.scheduleIdleEviction(entry);
        return;
      }
      this.disposeEntry(entry, "idle");
    }, this.idleTtlMs);
    if (typeof entry.idleTimer === "object" && "unref" in entry.idleTimer) {
      entry.idleTimer.unref();
    }
  }

  private makeTargetCapacity(requestingEntry: RuntimeEntry): void {
    const liveCount = [...this.entries.values()].filter(
      (entry) => entry.target !== undefined || entry.opening !== undefined,
    ).length;
    if (liveCount < this.maxTargets) return;
    const idle = [...this.entries.values()]
      .filter(
        (entry) =>
          entry !== requestingEntry &&
          entry.leases === 0 &&
          entry.pendingOperations === 0 &&
          entry.target?.host.isVisible() !== true &&
          (entry.target !== undefined || entry.opening !== undefined),
      )
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    if (idle[0]) this.disposeEntry(idle[0], "capacity");
    const afterEviction = [...this.entries.values()].filter(
      (entry) => entry.target !== undefined || entry.opening !== undefined,
    ).length;
    if (afterEviction >= this.maxTargets) {
      throw new Error(`background browser target limit reached (${this.maxTargets})`);
    }
  }

  private disposeEntry(entry: RuntimeEntry, reason?: "idle" | "capacity"): void {
    if (this.entries.get(entry.ownerId) !== entry) return;
    if (reason && (entry.target || entry.recovery)) {
      const closed = !entry.target && entry.recovery === "closed";
      this.continuity.delete(entry.ownerId);
      this.continuity.set(entry.ownerId, {
        partition: entry.partition,
        tabId: entry.tabId,
        url: safeCall(() => entry.target?.host.webContents.getURL()) ?? entry.lastUrl,
        title: safeCall(() => entry.target?.host.webContents.getTitle()) ?? entry.lastTitle,
        // Reclaiming an already closed entry does not turn the close into an
        // automatic resource eviction that tells the model to reopen it.
        reason: closed ? "closed" : reason,
        reopenable: closed ? entry.reopenable : undefined,
        expiresAt: this.deps.now() + this.continuityTtlMs,
      });
      this.pruneContinuity();
    }
    this.entries.delete(entry.ownerId);
    entry.disposed = true;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
    if (entry.target) {
      this.deps.detach(entry.target.host.webContents);
      entry.target.driver.dispose?.();
      entry.target.host.close();
    }
    entry.target = undefined;
  }

  private pruneContinuity(): void {
    for (const [ownerId, value] of this.continuity) {
      // A user close in the current run must not lapse into a fresh target
      // just because the run went quiet; only the count cap bounds it.
      if (value.reason === "closed" && !value.reopenable) continue;
      if (value.expiresAt <= this.deps.now()) this.continuity.delete(ownerId);
    }
    while (this.continuity.size > this.maxRememberedTargets) {
      this.continuity.delete(this.continuity.keys().next().value!);
    }
  }
}

function recoveryDetail(entry: RuntimeEntry): string {
  if (entry.recovery === "closed" && entry.reopenable) {
    return (
      `TARGET_CLOSED: the user closed this task's separate browser window (${entry.tabId}) ` +
      "during an earlier request. If the current request needs the browser, use " +
      "browser_navigate with the intended URL to reopen it, then take a new snapshot. " +
      `Its last URL was ${entry.lastUrl || "about:blank"}; all old element refs and read cursors have expired.`
    );
  }
  if (entry.recovery === "closed") {
    return (
      `TARGET_CLOSED: the user closed this task's separate browser window (${entry.tabId}), ` +
      "which stops browser automation for the current request. Every browser action, " +
      "including browser_navigate and request_takeover, is refused until the user sends a new request. " +
      "Do not retry, and do not switch to another page; tell the user the browser step stopped. " +
      `Its last URL was ${entry.lastUrl || "about:blank"}; all old element refs and read cursors have expired.`
    );
  }
  return (
    `TARGET_CLOSED: this task's tab ${entry.tabId} was ${entry.recovery === "idle" ? "reclaimed after idle time" : "reclaimed to free browser capacity"}. ` +
    `Its last URL was ${entry.lastUrl || "about:blank"}. Use browser_navigate with the intended URL to reopen this same task-owned tab, then take a new snapshot. The tabId remains valid; all old element refs and read cursors have expired. Do not retry the previous action or switch to another task's page.`
  );
}

export const backgroundBrowserRuntime = new BackgroundBrowserRuntime({
  deps: {
    // Interactive Sessions have a user to ask once the Host can raise a prompt;
    // unattended owners (automation) and an early start have no one, and hold.
    approve: (ownerId, confirmation) => {
      const sessionId = sessionIdForRuntimeOwner(ownerId);
      return sessionId && browserHostHooks()
        ? confirmBrowserAction(sessionId, confirmation)
        : undefined;
    },
  },
});

function positiveFiniteOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function isInternalPage(url: string): boolean {
  return url === "" || url === "about:blank";
}

function hasHighConsequenceName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return (
    normalized.length > 0 && SENSITIVE_WORDS.some((word) => normalized.includes(word.toLowerCase()))
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || new URL(url).protocol.replace(/:$/, "");
  } catch {
    return url || "(unknown)";
  }
}

function failResult(detail: string): BrowserResult {
  return {
    ok: false,
    detail,
    ...(detail.startsWith("TARGET_CLOSED:")
      ? { code: "TARGET_CLOSED" as const, retryable: false }
      : {}),
  };
}

function failImage(detail: string): BrowserImageData {
  return { ok: false, detail };
}

async function safely<T>(operation: () => Promise<T>, onError: (detail: string) => T): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    return onError(error instanceof Error ? error.message : String(error));
  }
}

function safeCall<T>(operation: () => T): T | undefined {
  try {
    return operation();
  } catch {
    return undefined;
  }
}
