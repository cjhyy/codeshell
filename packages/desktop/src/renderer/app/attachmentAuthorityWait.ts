import type { SessionUiAuthority } from "../sessionUiAuthority";
import type { AttachmentContext } from "./composerDraftTargets";

/** Longest an attachment waits for its own Session's workspace lookup. */
export const ATTACHMENT_AUTHORITY_WAIT_MS = 10_000;

/**
 * The latest committed renderer authority plus a change notification.
 *
 * Attachment selections outlive the render that started them. They must read
 * the authority as it is now, not the snapshot captured when the user picked.
 */
export interface AuthoritySignal {
  current(): SessionUiAuthority;
  publish(next: SessionUiAuthority): void;
  /** Resolves true on the next publish, false when the timeout passes first. */
  next(timeoutMs: number): Promise<boolean>;
}

export function createAuthoritySignal(initial: SessionUiAuthority): AuthoritySignal {
  let value = initial;
  const waiters = new Set<(changed: boolean) => void>();
  return {
    current: () => value,
    publish(next) {
      if (next === value) return;
      value = next;
      const pending = [...waiters];
      waiters.clear();
      for (const wake of pending) wake(true);
    },
    next(timeoutMs) {
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => wake(false), Math.max(0, timeoutMs));
        function wake(changed: boolean) {
          clearTimeout(timer);
          waiters.delete(wake);
          resolve(changed);
        }
        waiters.add(wake);
      });
    },
  };
}

/**
 * Prepare an attachment for an existing Session, waiting for that same
 * Session's workspace authority when it is still being read.
 *
 * Waiting never widens what may be staged: every attempt goes through the
 * ordinary synchronous prepare, which only accepts a verified workspace for the
 * live Session. Waiting stops as soon as the selection is no longer current,
 * the user moved to another Session, the lookup reached a real failure (after
 * one retry of a failed read), or the deadline passes.
 */
export async function prepareAttachmentWhenReady(input: {
  prepare: () => AttachmentContext | null;
  isCurrent: () => boolean;
  /** Engine Session id the live navigation target expects, or null for a draft. */
  liveEngineSessionId: () => string | null;
  signal: AuthoritySignal;
  timeoutMs?: number;
  now?: () => number;
}): Promise<AttachmentContext | null> {
  const now = input.now ?? Date.now;
  const deadline = now() + (input.timeoutMs ?? ATTACHMENT_AUTHORITY_WAIT_MS);
  const expected = input.liveEngineSessionId();
  let retried = false;
  for (;;) {
    if (!input.isCurrent()) return null;
    const context = input.prepare();
    if (context) return context;
    const live = input.liveEngineSessionId();
    // Drafts materialize synchronously; nothing to wait for. A different
    // live Session means the user left: never stage into either one.
    if (!expected || live !== expected) return null;
    const authority = input.signal.current();
    const target = authority.configurationTarget;
    if (!("sessionId" in target)) {
      // A project/no-repo fallback is a settled answer for this Session.
      return null;
    }
    if (target.sessionId === expected && authority.rootStatus === "unavailable") {
      const retry = authority.retryWorkspaceAuthority;
      if (!retry || retried) return null;
      retried = true;
      void retry().catch(() => undefined);
    } else if (target.sessionId === expected && authority.rootStatus !== "loading") {
      // Resolved, but the workspace itself is missing or invalid.
      return null;
    }
    // Same Session still loading, a retry in flight, or a render that has not
    // yet caught up with navigation: wait for the next committed authority.
    const remaining = deadline - now();
    if (remaining <= 0) return null;
    await input.signal.next(remaining);
  }
}
