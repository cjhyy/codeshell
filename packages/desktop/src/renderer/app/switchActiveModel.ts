import type { Dispatch, SetStateAction } from "react";

import { forgetDesktopModelChoice, noteDesktopModelChoice } from "./sessionModelRoute";

interface Params {
  nextModelKey: string;
  activeBucket: string;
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

/** The Host stops an external runtime once the native model is saved. */
export function switchActiveModel({
  nextModelKey,
  activeBucket,
  hostModelKey = null,
  setModelOverrides,
  save,
}: Params): Promise<void> {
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

  return saved ?? Promise.resolve();
}
