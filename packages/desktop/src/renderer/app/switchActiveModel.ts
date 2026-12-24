import type { Dispatch, SetStateAction } from "react";

import { isExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import { forgetExternalRuntimeSession } from "../externalRuntimeRun";

import { forgetDesktopModelChoice, noteDesktopModelChoice } from "./sessionModelRoute";

interface Params {
  currentModelKey: string | null;
  nextModelKey: string;
  activeBucket: string;
  activeSessionId: string | null;
  /** The Host row's model when the pick is made (null for a draft). */
  hostModelKey?: string | null;
  setModelOverrides: Dispatch<SetStateAction<Record<string, string>>>;
  /**
   * Write the pick through to the Host (`sessions/updateSettings`). Resolves
   * `false` when the Host refused it, `undefined` when there is no Session row
   * to write (a draft keeps its pick for the first run).
   */
  save?: (patch: { model: string; effort: null }) => Promise<boolean | undefined>;
}

/** Keep native and external runtime lifecycles mutually exclusive for one Session. */
export function switchActiveModel({
  currentModelKey,
  nextModelKey,
  activeBucket,
  activeSessionId,
  hostModelKey = null,
  setModelOverrides,
  save,
}: Params): Promise<void> {
  const wasExternal = isExternalRuntimeModelKey(currentModelKey);
  const nextExternal = isExternalRuntimeModelKey(nextModelKey);
  noteDesktopModelChoice(activeBucket, nextModelKey, hostModelKey);
  setModelOverrides((previous) => ({ ...previous, [activeBucket]: nextModelKey }));

  // Shown at once; the Host row confirms it. A refused write returns the
  // composer to the Host's model instead of keeping a pick that never landed.
  const saved = save?.({ model: nextModelKey, effort: null }).then((result) => {
    if (result !== false) return;
    forgetDesktopModelChoice(activeBucket, nextModelKey);
    setModelOverrides((previous) => {
      if (previous[activeBucket] !== nextModelKey) return previous;
      const next = { ...previous };
      if (hostModelKey) next[activeBucket] = hostModelKey;
      else delete next[activeBucket];
      return next;
    });
  });

  if (wasExternal && !nextExternal && activeSessionId) {
    forgetExternalRuntimeSession(activeSessionId);
    void window.codeshell.externalRuntime.stop(activeSessionId).catch((error) => {
      window.codeshell.log("external_runtime.model_switch_stop_failed", {
        sessionId: activeSessionId,
        error: String(error),
      });
    });
  }
  return saved ?? Promise.resolve();
}
