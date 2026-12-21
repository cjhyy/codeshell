import type { Dispatch, SetStateAction } from "react";

import { isExternalRuntimeModelKey } from "../../shared/external-runtime-models";
import { forgetExternalRuntimeSession } from "../externalRuntimeRun";

import { noteDesktopModelChoice } from "./useSessionModelReconcile";

interface Params {
  currentModelKey: string | null;
  nextModelKey: string;
  activeBucket: string;
  activeSessionId: string | null;
  setModelOverrides: Dispatch<SetStateAction<Record<string, string>>>;
}

/** Keep native and external runtime lifecycles mutually exclusive for one Session. */
export function switchActiveModel({
  currentModelKey,
  nextModelKey,
  activeBucket,
  activeSessionId,
  setModelOverrides,
}: Params): void {
  const wasExternal = isExternalRuntimeModelKey(currentModelKey);
  const nextExternal = isExternalRuntimeModelKey(nextModelKey);
  noteDesktopModelChoice(activeBucket, nextModelKey);
  setModelOverrides((previous) => ({ ...previous, [activeBucket]: nextModelKey }));

  if (wasExternal && !nextExternal && activeSessionId) {
    forgetExternalRuntimeSession(activeSessionId);
    void window.codeshell.externalRuntime.stop(activeSessionId).catch((error) => {
      window.codeshell.log("external_runtime.model_switch_stop_failed", {
        sessionId: activeSessionId,
        error: String(error),
      });
    });
  }
}
