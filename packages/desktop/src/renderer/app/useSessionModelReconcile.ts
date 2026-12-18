import { loadSessionIndex, renameSessionLocal } from "../transcripts";
import { workbenchClient } from "../session-connection";
import {
  useSyncExternalStore,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { persistedWorkbenchModelKey } from "../../shared/external-runtime-models";
import { afterRecoveryStatus } from "./workbenchRecoveryStatus";

export const SESSION_MODEL_RESELECT = "";

/**
 * The model a Session hands to a Panel App binding. The reselect marker is
 * renderer presentation state: it says the Session has no model on record, so
 * the binding states none rather than the marker or a default the Session
 * never ran on.
 */
export function panelBindingModelKey(
  override: string | undefined,
  fallback: string | null,
): string | null {
  if (override === SESSION_MODEL_RESELECT) return null;
  return override ?? fallback;
}

/**
 * Model choices the Desktop user made in this renderer, per bucket. Such a
 * choice is a next-turn intent the disk cannot know yet, so opening the
 * Session must not replace it with the model its last run used.
 */
const desktopModelChoices = new Map<string, string>();
const sentChoices = new Map<string, number>();
let activationSequence = 0;

export function noteDesktopModelChoice(bucket: string, modelKey: string): void {
  desktopModelChoices.set(bucket, modelKey);
  sentChoices.delete(bucket);
}

export function hasDesktopModelChoice(bucket: string, key: string | undefined): key is string {
  return !!key && desktopModelChoices.get(bucket) === key;
}

export function pendingDesktopModelChoice(bucket: string, key: string | null) {
  return key && !sentChoices.has(bucket) && hasDesktopModelChoice(bucket, key) ? key : undefined;
}

export function markDesktopModelChoiceSent(bucket: string, key: string | null): void {
  if (key && hasDesktopModelChoice(bucket, key) && !sentChoices.has(bucket))
    sentChoices.set(bucket, activationSequence);
}

export type WorkbenchModelRoute =
  | {
      key: string | null;
      confirmation?: object;
      /** Where a not-yet-run Session's model came from (session / profile / default). */
      source?: import("../../shared/session-execution-model").ExecutionModelSource;
      /** Explicit reasoning effort that must reach the run (profile preference). */
      effort?: string;
    }
  /** `message` carries a specific, user-facing reason (e.g. an unavailable profile base). */
  | {
      reason: "loading" | "reselect";
      message?: string;
      /**
       * A settled model whose next turn still waits on its profile's effort:
       * shown as the current model, and an already captured launch keeps it.
       */
      held?: { key: string; confirmation?: object };
    };

// Materializing a draft may start a lookup for its own identity. Keep
// that first choice pinned. For an existing chat, only the exact confirmed
// model may outlive its view while resolving profile effort.
export function holdsWorkbenchRoute(
  current: WorkbenchModelRoute,
  captured: WorkbenchModelRoute,
  firstRun: boolean,
  bucket: string,
  key: string | null,
) {
  if (!("reason" in current) || current.reason !== "loading") return false;
  if (firstRun) return key === null || hasDesktopModelChoice(bucket, key);
  return (
    "key" in captured &&
    current.held?.key === key &&
    current.held.confirmation === captured.confirmation
  );
}

type Activation = {
  bucket: string;
  sessionId: string | null;
  sequence: number;
  connection?: object;
};

/** Apply a persisted Session model unless it conflicts with an unsent Desktop choice. */
export function reconcileModelOverride(
  overrides: Record<string, string>,
  bucket: string,
  persisted: string,
  choices: ReadonlyMap<string, string> = desktopModelChoices,
): Record<string, string> {
  const current = overrides[bucket];
  if (current === persisted) return overrides;
  if (current !== undefined && choices.get(bucket) === current) return overrides;
  return { ...overrides, [bucket]: persisted };
}

/**
 * Opening a Session shows the model it actually runs on. Live changes from
 * another client arrive through agent/mobileSessionSettings; this covers the
 * ones made while this renderer was not listening.
 */
export function useSessionModelReconcile(
  bucket: string,
  engineSessionId: string | null,
  setModelOverrides: Dispatch<SetStateAction<Record<string, string>>>,
  pendingFirstRun = false,
  projectId: string | null = null,
): (bucket: string, sessionId: string, override?: string) => WorkbenchModelRoute {
  const bridge = window.codeshell.sessionV3;
  const client = workbenchClient();
  const hello = useSyncExternalStore(
    (notify) => client?.observe(notify) ?? (() => {}),
    () => client?.hello,
  );
  const available = bridge ? !!hello : typeof window.codeshell.listDiskSessions === "function";
  const [selection, setSelection] = useState<{
    active?: Activation;
    byBucket: ReadonlyMap<string, Activation>;
  }>(() => ({ byBucket: new Map() }));
  const [loaded, setLoaded] = useState<
    ReadonlyMap<string, { activation: Activation; key: string | null }>
  >(() => new Map());
  let active = selection.active;
  let activations = selection.byBucket;
  // Invalidate a revisited bucket in render, before either the composer or a
  // queue effect can use the last activation's confirmation.
  if (
    active?.bucket !== bucket ||
    active.sessionId !== engineSessionId ||
    active.connection !== hello
  ) {
    active = {
      bucket,
      sessionId: engineSessionId,
      sequence: ++activationSequence,
      connection: hello,
    };
    activations = new Map(activations).set(bucket, active);
    setSelection({ active, byBucket: activations });
  }
  const activation = active;
  const liveActivation = useRef(activation);
  liveActivation.current = activation;
  useEffect(() => {
    if (!engineSessionId || !available || pendingFirstRun) return;
    if ((sentChoices.get(bucket) ?? activation.sequence) < activation.sequence) {
      sentChoices.delete(bucket);
      desktopModelChoices.delete(bucket);
    }
    let cancelled = false;
    const isCurrent = () => !cancelled && liveActivation.current === activation;
    let close: (() => void) | undefined;
    const load = async () => {
      if (bridge) {
        if (!client || !hello || client.hello !== hello)
          throw Error("Desktop Session disconnected");
        // Like the feed's first open, never read the Session before Main has
        // finished a recovery the user already confirmed (one shared read).
        await afterRecoveryStatus(hello, engineSessionId);
        if (!isCurrent() || client.hello !== hello) throw Error("Desktop Session changed");
        // Recheck the effective choice after a run without retiring the live feed.
        const reader = client.inspect(engineSessionId, projectId ?? bridge.unassignedProject);
        close = reader.close;
        try {
          await reader.view.refresh();
        } catch (error) {
          // A just-completed turn can precede its history projection. Only
          // retry that read once, never a denial, a command or a stale view.
          if (
            !isCurrent() ||
            client.hello !== hello ||
            !(error instanceof Error) ||
            !("code" in error) ||
            error.code !== -32012
          )
            throw error;
          await reader.view.refresh();
        }
        if (client.hello !== hello) throw Error("Desktop Session changed");
        const session = reader.view.state.session;
        if (isCurrent() && session?.titleSource === "generated") {
          const alias = loadSessionIndex(projectId).sessions.find(
            (row) => (row.engineSessionId ?? row.id) === engineSessionId,
          );
          if (alias && !alias.titleManual && alias.title !== session.title)
            renameSessionLocal(projectId, alias.id, session.title);
        }
        const view = client.current;
        const failure = view?.state.error;
        if (
          isCurrent() &&
          client.selectedSessionId === engineSessionId &&
          failure &&
          typeof failure === "object" &&
          "code" in failure &&
          failure.code === -32012
        )
          void view?.refresh().catch(() => {});
        return session?.effective.model ?? null;
      }
      const { sessions } = await window.codeshell.listDiskSessions({
        limit: 1,
        sessionId: engineSessionId,
      });
      const row = sessions.find(
        ({ id, engineSessionId: listedId }) =>
          id === engineSessionId && (listedId === undefined || listedId === engineSessionId),
      );
      return row ? persistedWorkbenchModelKey(row) : null;
    };
    const read = async () => {
      try {
        const persisted = await load();
        if (!isCurrent()) return;
        setLoaded((previous) => new Map(previous).set(bucket, { activation, key: persisted }));
        // The Host has caught up with the choice (it was sent), so it no longer
        // needs protection from a later change made by another client.
        if (desktopModelChoices.get(bucket) === persisted) {
          desktopModelChoices.delete(bucket);
          sentChoices.delete(bucket);
        }
        setModelOverrides((previous) =>
          reconcileModelOverride(previous, bucket, persisted ?? SESSION_MODEL_RESELECT),
        );
      } catch (error) {
        if (isCurrent()) {
          setLoaded((previous) => new Map(previous).set(bucket, { activation, key: null }));
          setModelOverrides((previous) =>
            reconcileModelOverride(previous, bucket, SESSION_MODEL_RESELECT),
          );
        }
        window.codeshell.log("session.model_reconcile_failed", {
          sessionId: engineSessionId,
          error: String(error),
        });
      } finally {
        close?.();
      }
    };
    void read();
    return () => {
      cancelled = true;
      close?.();
    };
  }, [
    activation,
    bucket,
    engineSessionId,
    pendingFirstRun,
    available,
    projectId,
    bridge,
    client,
    hello,
    setModelOverrides,
  ]);
  return (targetBucket, sessionId, override) => {
    const latest = activations.get(targetBucket);
    if (bridge && (!hello || latest?.connection !== hello)) return { reason: "loading" };
    // An explicit choice authorizes its next turn. After dispatch it can
    // continue the same activation, while a revisit checks the persisted model again.
    if (
      latest?.sessionId === sessionId &&
      (sentChoices.get(targetBucket) ?? latest.sequence) >= latest.sequence &&
      hasDesktopModelChoice(targetBucket, override)
    ) return { key: override, confirmation: latest };
    if (!available) return { reason: "reselect" };
    const result = loaded.get(targetBucket);
    if (
      !result ||
      result.activation !== latest ||
      result.activation.sessionId !== sessionId
    ) return { reason: "loading" };
    return result.key === null
      ? { reason: "reselect" }
      : { key: result.key, confirmation: result.activation };
  };
}
