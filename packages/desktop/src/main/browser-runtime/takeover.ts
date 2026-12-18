import type {
  BrowserResult,
  BrowserSnapshot,
  BrowserTakeoverReason,
  BrowserTakeoverReceipt,
} from "@cjhyy/code-shell-core";

export interface TakeoverTarget {
  title: string;
  url: string;
  show(): void | Promise<void>;
  resume(): Promise<BrowserSnapshot>;
  closed(listener: () => void): () => void;
  dispose(): void;
}

interface Entry {
  sessionId: string;
  owner: string;
  receipt: BrowserTakeoverReceipt;
  target?: TakeoverTarget;
  snapshot?: BrowserSnapshot;
  opening?: Promise<BrowserResult>;
  returning?: Promise<void>;
  unsubscribe?: () => void;
  listeners: Set<() => void>;
}

const unknown = (): BrowserResult => ({
  ok: false,
  code: "TARGET_CLOSED",
  detail: "Browser handoff is no longer available.",
});
const busy = (): BrowserResult => ({
  ok: false,
  code: "NEEDS_HUMAN",
  detail:
    "The user has the browser. Wait for them to return it or cancel. Other conversation can continue.",
});

/** A handoff holds the same tab until an explicit user gesture, window close or session stop. */
export class BrowserTakeovers {
  private entries = new Map<string, Entry>();
  private active = new Map<string, Entry>();
  private changeListeners = new Set<() => void>();

  waiting(owner: string): boolean {
    return this.active.has(owner);
  }

  /** Every handoff waiting for a person: its session, id and reason, nothing of the page. */
  waitingList(): { sessionId: string; id: string; reason: BrowserTakeoverReason }[] {
    return [...this.active.values()].map((entry) => ({
      sessionId: entry.sessionId,
      id: entry.receipt.id,
      reason: entry.receipt.reason,
    }));
  }

  /** Called after a handoff starts or ends; carries nothing, readers ask again. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch {
        // A reader's failure must not affect the handoff itself.
      }
    }
  }

  start(
    sessionId: string,
    owner: string,
    id: string,
    reason: BrowserTakeoverReason,
    open: () => Promise<TakeoverTarget>,
  ): Promise<BrowserResult> {
    const existing = this.entries.get(id);
    if (existing)
      return existing.owner !== owner
        ? Promise.resolve(unknown())
        : (existing.opening ?? Promise.resolve(this.result(existing)));
    if (this.active.has(owner)) return Promise.resolve(busy());
    if (this.active.size >= 128)
      return Promise.resolve({
        ok: false,
        code: "FAILED",
        detail: "Too many waiting browser handoffs.",
      });
    const entry: Entry = {
      sessionId,
      owner,
      receipt: { id, reason, state: "waiting", title: "", url: "" },
      listeners: new Set(),
    };
    this.entries.set(id, entry);
    this.active.set(owner, entry);
    this.changed();
    entry.opening = (async () => {
      const target = await open();
      if (entry.receipt.state !== "waiting") {
        target.dispose();
        return this.result(entry);
      }
      entry.target = target;
      entry.receipt = {
        ...entry.receipt,
        title: target.title.slice(0, 512),
        url: target.url.slice(0, 2048),
      };
      // No page picture is taken: a handoff page is usually a sign-in,
      // verification or personal-details form the user is about to fill in.
      entry.unsubscribe = target.closed(() => this.finish(entry, "cancelled"));
      return this.result(entry);
    })()
      .catch((error) => {
        this.finish(entry, "cancelled");
        return { ok: false, code: "FAILED" as const, detail: String(error) };
      })
      .finally(() => {
        entry.opening = undefined;
      });
    return entry.opening;
  }

  private result(entry: Entry): BrowserResult {
    return {
      ok: true,
      takeover: { ...entry.receipt },
      ...(entry.snapshot ? { resumedSnapshot: entry.snapshot } : {}),
    };
  }

  /** The worker receives the observation. Only the owning UI can return control. */
  async status(owner: string, id: string, waitMs = 0, cancel = false): Promise<BrowserResult> {
    const entry = this.entries.get(id);
    if (!entry || entry.owner !== owner) return unknown();
    if (cancel) this.finish(entry, "cancelled");
    if (entry.receipt.state === "waiting" && Number.isFinite(waitMs) && waitMs > 0) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          entry.listeners.delete(done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(waitMs, 10_000));
        entry.listeners.add(done);
      });
    }
    return this.result(entry);
  }

  async present(
    sessionId: string,
    id: string,
    action: "status" | "open" | "return" | "cancel",
    assertCurrent?: () => void,
  ) {
    const entry = this.entries.get(id);
    if (!entry || entry.sessionId !== sessionId) return null;
    if (entry.opening) await entry.opening;
    assertCurrent?.();
    if (this.entries.get(id) !== entry) return null;
    const target = entry.target;
    // The user may always give up a handoff, including one whose tab is gone.
    if (action === "cancel") this.finish(entry, "cancelled");
    if (entry.receipt.state === "waiting" && target) {
      if (action === "open") await target.show();
      if (action === "return") {
        entry.returning ??= (async () => {
          const snapshot = await target.resume();
          if (entry.receipt.state === "waiting") {
            entry.snapshot = {
              url: snapshot.url.slice(0, 2048),
              title: snapshot.title?.slice(0, 512),
              snapshotId: snapshot.snapshotId,
              documentId: snapshot.documentId,
              detail: snapshot.detail?.slice(0, 1024),
              needsHuman: snapshot.needsHuman?.slice(0, 512),
              elements: snapshot.elements
                .slice(0, 64)
                .map(({ ref, role, name, sensitive, requiresHumanInput }) => ({
                  ref: ref.slice(0, 128),
                  role: role.slice(0, 64),
                  name: name.slice(0, 180),
                  sensitive,
                  requiresHumanInput,
                })),
            };
            this.finish(entry, "returned");
          }
        })().finally(() => {
          entry.returning = undefined;
        });
        await entry.returning;
      }
    }
    assertCurrent?.();
    if (this.entries.get(id) !== entry) return null;
    return { ...entry.receipt };
  }

  cancelOwner(owner: string): void {
    const entry = this.active.get(owner);
    if (entry) this.finish(entry, "cancelled");
  }

  cancelSession(sessionId: string): void {
    for (const entry of this.active.values())
      if (entry.sessionId === sessionId) this.finish(entry, "cancelled");
  }

  forgetSession(sessionId: string): void {
    for (const [id, entry] of this.entries) {
      if (entry.sessionId !== sessionId) continue;
      this.finish(entry, "cancelled");
      this.entries.delete(id);
    }
  }

  private finish(entry: Entry, state: "returned" | "cancelled"): void {
    if (entry.receipt.state !== "waiting") return;
    entry.receipt = { ...entry.receipt, state };
    this.active.delete(entry.owner);
    entry.unsubscribe?.();
    entry.target?.dispose();
    entry.unsubscribe = undefined;
    entry.target = undefined;
    for (const done of entry.listeners) done();
    this.changed();
    // Keep recent settled receipts for replay and late worker polls; never evict a waiting user.
    if (this.entries.size > 256) {
      for (const [id, other] of this.entries) {
        if (other.receipt.state !== "waiting" && other !== entry) this.entries.delete(id);
        if (this.entries.size <= 256) break;
      }
    }
  }
}

export const browserTakeovers = new BrowserTakeovers();
