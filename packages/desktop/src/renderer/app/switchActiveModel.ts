import type { Dispatch, SetStateAction } from "react";

import { isExternalRuntimeModelKey } from "../../shared/external-runtime-models";
import { forgetExternalRuntimeSession } from "../externalRuntimeRun";
import { bindEngineSession, type SessionIndex } from "../transcripts";
import { noteDesktopModelChoice } from "./useSessionModelReconcile";

interface Params {
  currentModelKey: string | null;
  nextModelKey: string;
  activeBucket: string;
  activeProjectId: string | null;
  activeProjectBucketSegment: string;
  activeSessionId: string | null;
  engineSessionId: string | null;
  setModelOverrides: Dispatch<SetStateAction<Record<string, string>>>;
  setSessionIndices: Dispatch<SetStateAction<Record<string, SessionIndex>>>;
}

/** Keep native and external runtime lifecycles mutually exclusive for one Session. */
export function switchActiveModel({
  currentModelKey,
  nextModelKey,
  activeBucket,
  activeProjectId,
  activeProjectBucketSegment,
  activeSessionId,
  engineSessionId,
  setModelOverrides,
  setSessionIndices,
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
    const repaired = bindEngineSession(activeProjectId, activeSessionId, activeSessionId);
    setSessionIndices((previous) => ({
      ...previous,
      [activeProjectBucketSegment]: repaired,
    }));
  }

  // The v3 launcher commits this choice through the authorized Session
  // settings operation. A worker configure here can race that admission.
  if (engineSessionId && !nextExternal && !window.codeshell.sessionV3) {
    const targetEngineId = wasExternal && activeSessionId ? activeSessionId : engineSessionId;
    void window.codeshell
      .configure({ sessionId: targetEngineId, model: nextModelKey })
      .catch((error) => {
        window.codeshell.log("session.model_switch_failed", {
          sessionId: targetEngineId,
          model: nextModelKey,
          error: String(error),
        });
      });
  }
}
