import type { SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";
import { normalizeExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import type { SessionSummary } from "../../shared/workbench-session";

export const SESSION_MODEL_RESELECT = "";

/**
 * The model a Session hands to a Panel App binding. The reselect marker means
 * the Session has no model on record, so the binding states none rather than
 * the marker or a default the Session never ran on.
 */
export function panelBindingModelKey(
  override: string | undefined,
  fallback: string | null,
): string | null {
  if (override === SESSION_MODEL_RESELECT) return null;
  return override ?? fallback;
}

/**
 * The Host-authoritative model of a registered Session: its explicit setting,
 * else the effective (defaulted) one the Host resolved for it.
 */
export function sessionRowModel(row: SessionDirectoryEntry | undefined): string | null {
  const model = row?.settings.model ?? row?.effective.model;
  // A Session saved by 0.8.0 keeps working on the runtime model that replaced its key.
  return model ? normalizeExternalRuntimeModelKey(model) : null;
}

/**
 * Model picks the Desktop user made in this renderer that the Host directory
 * has not confirmed yet. Each is shown optimistically (it was already sent
 * through `sessions/updateSettings`) until the Session's directory row reports
 * it. `base` is the row's model when the pick was made: if the row later moves
 * to a third model, another client changed it and the Host wins.
 */
const desktopModelChoices = new Map<string, { key: string; base: string | null }>();

export function noteDesktopModelChoice(
  bucket: string,
  modelKey: string,
  base: string | null = null,
): void {
  desktopModelChoices.set(bucket, { key: modelKey, base });
}

/** Move the explicit-selection marker with its override when a panel gives a draft an id. */
export function moveDesktopModelChoice(from: string, to: string): void {
  const choice = desktopModelChoices.get(from);
  if (!choice || from === to) return;
  desktopModelChoices.set(to, choice);
  desktopModelChoices.delete(from);
}

export function forgetDesktopModelChoice(bucket: string, modelKey?: string): void {
  if (modelKey === undefined || desktopModelChoices.get(bucket)?.key === modelKey)
    desktopModelChoices.delete(bucket);
}

/** Drop every unconfirmed pick (a new Host connection or a test's fresh Host). */
export function clearDesktopModelChoices(): void {
  desktopModelChoices.clear();
}

export function hasDesktopModelChoice(bucket: string, key: string | undefined): key is string {
  return !!key && desktopModelChoices.get(bucket)?.key === key;
}

/** A pick the Host has not confirmed yet; the next launch writes it first. */
export function pendingDesktopModelChoice(bucket: string, key: string | null) {
  return key && hasDesktopModelChoice(bucket, key) ? key : undefined;
}

export type WorkbenchModelRoute =
  | {
      key: string | null;
      /** Where a not-yet-run Session's model came from (session / profile / default). */
      source?: import("@cjhyy/code-shell-core/browser/session").ExecutionModelSource;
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
      held?: { key: string };
    };

// Materializing a draft may start a lookup for its own identity. Keep that
// first choice pinned. For an existing chat, only the same settled model may
// outlive its view while resolving profile effort.
export function holdsWorkbenchRoute(
  current: WorkbenchModelRoute,
  firstRun: boolean,
  bucket: string,
  key: string | null,
) {
  if (!("reason" in current) || current.reason !== "loading") return false;
  if (firstRun) return key === null || hasDesktopModelChoice(bucket, key);
  return current.held?.key === key;
}

/**
 * Next-turn model of a Session that has already run. The Host directory row
 * is the authority; an unconfirmed Desktop pick is shown over it until the row
 * reports the pick (or another client moves the row elsewhere). A Session the
 * Host has not listed yet (a just-materialized draft) keeps its local choice.
 * Only a Session with neither waits, and only a listed Session the Host has no
 * model for asks to reselect.
 */
export function existingSessionModelRoute(
  bucket: string,
  summary: SessionSummary | undefined,
  override: string | undefined,
): WorkbenchModelRoute {
  const row = summary?.directory;
  const hostModel = row ? sessionRowModel(row) : null;
  const choice = desktopModelChoices.get(bucket);
  if (choice && row) {
    // Confirmed, or superseded by another writer: the row is current again.
    // Idempotent, so it is safe in render.
    const superseded = choice.base !== null && hostModel !== null && hostModel !== choice.base;
    if (hostModel === choice.key || superseded) desktopModelChoices.delete(bucket);
    else return { key: choice.key };
  }
  if (!row) {
    const local = choice?.key ?? (override || undefined);
    return local ? { key: local } : { reason: "loading" };
  }
  if (hostModel) return { key: hostModel };
  return override ? { key: override } : { reason: "reselect" };
}
