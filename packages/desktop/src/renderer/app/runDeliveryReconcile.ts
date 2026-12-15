import { readRunDelivery } from "../../shared/agent-delivery";
import { DesktopHostErrors, type DesktopHostDelivery } from "../../shared/desktop-host-protocol";
import { reduceTopLevelRunLifecycle } from "../../shared/top-level-run-lifecycle";
import type { SessionSnapshot } from "../../preload/session-stream-types";
import type { MessagesReducerState } from "../messageTypes";
import type { TranscriptsAction } from "../transcriptsReducer";
import type { ToastOptions } from "../ui/toastState";

/**
 * One read-only check after a run command whose outcome is unknown. The
 * attempts and the deadline are fixed: the check ends on its own and never
 * sends the command again.
 */
export { readRunDelivery };
export const runDeliveryCheck = { retryDelaysMs: [250, 1000, 2000], readTimeoutMs: 8000 };

export type RunDeliveryEvidence = "running" | "finished" | "unknown";

/**
 * What the session's retained output proves about the turn opened by
 * `clientMessageId`. Only events carrying that identity count, and never under
 * a run id that existed before the send. `running` also requires that the
 * session's current top-level run is this one, not a later turn.
 */
export function runDeliveryEvidence(
  snapshot: SessionSnapshot,
  clientMessageId: string,
  previousRunIds: ReadonlySet<string | undefined>,
): RunDeliveryEvidence {
  let lifecycle: ReturnType<typeof reduceTopLevelRunLifecycle> = { running: false };
  let seen = false;
  let ended = false;
  for (const value of [
    ...snapshot.events.map((entry) => entry.event),
    ...(snapshot.liveTail ?? []),
  ]) {
    lifecycle = reduceTopLevelRunLifecycle(lifecycle, value);
    const event = value as {
      type?: string;
      agentId?: string;
      runId?: string;
      clientMessageId?: string;
    };
    if (!event || event.agentId || event.clientMessageId !== clientMessageId) continue;
    if (event.runId && previousRunIds.has(event.runId)) return "unknown";
    seen = true;
    if (event.type === "turn_complete" || event.type === "error") ended = true;
  }
  if (!seen) return "unknown";
  if (ended) return "finished";
  return snapshot.topLevelRunning !== false &&
    lifecycle.running &&
    lifecycle.clientMessageId === clientMessageId
    ? "running"
    : "unknown";
}

const transportFailure = (error: unknown): boolean => {
  const message = String((error as { message?: unknown } | null)?.message ?? "");
  return [DesktopHostErrors.revoked, DesktopHostErrors.reconnecting].some((code) =>
    message.endsWith(`(${code})`),
  );
};

/** A bounded read: a few spaced attempts while the Host reconnects, one deadline overall. */
async function readSnapshot(
  read: () => Promise<SessionSnapshot>,
  canContinue: () => boolean,
): Promise<SessionSnapshot | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve(undefined);
    }, runDeliveryCheck.readTimeoutMs);
  });
  const attempts = async (): Promise<SessionSnapshot | undefined> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await read();
      } catch (error) {
        const delay = runDeliveryCheck.retryDelaysMs[attempt];
        if (delay === undefined || !transportFailure(error)) return undefined;
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (expired || !canContinue()) return undefined;
      }
    }
  };
  try {
    return await Promise.race([attempts(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export interface RunDeliveryScope {
  delivery: DesktopHostDelivery;
  bucket: string;
  /** The session the command was addressed to; the only one that is read. */
  sessionId: string;
  clientMessageId: string;
  /** Run ids this conversation already showed before the send. */
  previousRunIds: ReadonlySet<string | undefined>;
  /** False once this launch was stopped, replaced or fenced by a recovery. */
  current(): boolean;
  /** This launch's own terminal already arrived on the stream. */
  streamedTerminal(): boolean;
  transcript(): MessagesReducerState | undefined;
  setBusyForKey(bucket: string, busy: boolean): void;
  runningBucketRef: { current: string | null };
  dispatch(action: TranscriptsAction): void;
  toast(options: ToastOptions): void;
  t(key: string): string;
}

/**
 * Settles a run command that failed in transit. Returns true when nothing
 * shows that the session received the input (unsent, or still unknown after
 * the check), so the caller may put back what only an unreceived input owns.
 */
export async function reconcileRunDelivery(scope: RunDeliveryScope): Promise<boolean> {
  const { bucket, clientMessageId } = scope;
  window.codeshell.log("run.delivery", { bucket, delivery: scope.delivery });
  const release = () => {
    scope.setBusyForKey(bucket, false);
    if (scope.runningBucketRef.current === bucket) scope.runningBucketRef.current = null;
  };
  const visible = () =>
    !!scope
      .transcript()
      ?.messages.some((m) => m.kind === "user" && m.clientMessageId === clientMessageId);
  const report = (state: "notSent" | "running" | "finished" | "unknown") => {
    if (!visible()) return;
    const text = scope.t(`misc.runDelivery.${state}`);
    scope.dispatch({
      type: "system_notice",
      bucket,
      id: `run-delivery:${clientMessageId}`,
      text,
    });
    if (state === "notSent" || state === "unknown")
      scope.toast({ message: text, variant: "error" });
  };
  if (scope.delivery === "not_sent") {
    release();
    report("notSent");
    return true;
  }
  if (scope.streamedTerminal()) {
    release();
    return false;
  }
  scope.toast({ message: scope.t("misc.runDelivery.checking") });
  const read = window.codeshell.subscribeSession;
  const snapshot = read
    ? await readSnapshot(() => read(scope.sessionId, 0), scope.current)
    : undefined;
  if (!scope.current()) return false;
  if (scope.streamedTerminal()) {
    release();
    return false;
  }
  const evidence = snapshot
    ? runDeliveryEvidence(snapshot, clientMessageId, scope.previousRunIds)
    : "unknown";
  if (evidence !== "running") release();
  report(evidence);
  return evidence === "unknown";
}
