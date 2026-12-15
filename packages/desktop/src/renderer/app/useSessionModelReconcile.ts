import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { persistedWorkbenchModelKey } from "../../shared/external-runtime-models";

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

type Activation = {
  bucket: string;
  sessionId: string | null;
  sequence: number;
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
): (bucket: string, sessionId: string, override?: string) => WorkbenchModelRoute {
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
  if (active?.bucket !== bucket || active.sessionId !== engineSessionId) {
    active = { bucket, sessionId: engineSessionId, sequence: ++activationSequence };
    activations = new Map(activations).set(bucket, active);
    setSelection({ active, byBucket: activations });
  }
  const activation = active;
  const readDisk = typeof window.codeshell.listDiskSessions === "function";
  const liveActivation = useRef(activation);
  liveActivation.current = activation;
  useEffect(() => {
    if (!engineSessionId || !readDisk || pendingFirstRun) return;
    if ((sentChoices.get(bucket) ?? activation.sequence) < activation.sequence) {
      sentChoices.delete(bucket);
      desktopModelChoices.delete(bucket);
    }
    let cancelled = false;
    const isCurrent = () => !cancelled && liveActivation.current === activation;
    const read = async () => {
      try {
        const { sessions } = await window.codeshell.listDiskSessions({
          limit: 1,
          sessionId: engineSessionId,
        });
        if (!isCurrent()) return;
        const row = sessions.find(
          ({ id, engineSessionId: listedId }) =>
            id === engineSessionId && (listedId === undefined || listedId === engineSessionId),
        );
        const persisted = row ? persistedWorkbenchModelKey(row) : null;
        setLoaded((previous) => new Map(previous).set(bucket, { activation, key: persisted }));
        // Disk has caught up with the choice (it was sent), so it no longer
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
      }
    };
    void read();
    return () => {
      cancelled = true;
    };
  }, [activation, bucket, engineSessionId, pendingFirstRun, readDisk, setModelOverrides]);
  return (targetBucket, sessionId, override) => {
    const latest = activations.get(targetBucket);
    // An explicit choice authorizes its next turn. After dispatch it can
    // continue the same activation, while a revisit consults disk again.
    if (
      latest?.sessionId === sessionId &&
      (sentChoices.get(targetBucket) ?? latest.sequence) >= latest.sequence &&
      hasDesktopModelChoice(targetBucket, override)
    ) return { key: override, confirmation: latest };
    if (!readDisk) return { reason: "reselect" };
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
