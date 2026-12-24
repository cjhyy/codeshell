import { notifyRunInterrupted, notifyRunStopRequested } from "./run-stop-signals.js";
import { captureOutputHistoryWrite } from "./session-output-history-lease.js";
import { createExternalMainToolDispatch } from "./external-runtime-interactive-tools.js";
import { ExternalRuntimeLifecycle } from "./external-runtime-lifecycle.js";
import type { ExternalRuntimeServiceDeps } from "./external-runtime-service-deps.js";
import { runProofAutoApproves } from "@cjhyy/code-shell-host/session-v2";
import { createDesktopRuntimeLaunchResolver } from "./runtime-launch-environment.js";
import { desktopExternalRuntimeMimi } from "./external-runtime-mimi-tools.js";
import { nativeRuntimePolicy } from "./external-runtime-computer-use.js";

export {
  EXTERNAL_RUNTIME_CONFIGURATION_LOCKED,
  type DesktopExternalRuntimeTurnInput,
  type ExternalRuntimeStartRequest,
} from "./external-runtime-lifecycle.js";
export type {
  ExternalRuntimeServiceDeps,
  ExternalRuntimeBackgroundWorkDelivery,
} from "./external-runtime-service-deps.js";

/** The in-process entry point used while the Host cutover is guarded. */
export class ExternalRuntimeService extends ExternalRuntimeLifecycle {
  constructor(deps: ExternalRuntimeServiceDeps) {
    super(
      {
        mimi: desktopExternalRuntimeMimi,
        ...deps,
        prepareRuntimeLaunch: deps.prepareRuntimeLaunch ?? createDesktopRuntimeLaunchResolver(),
        runProofAutoApproves,
        captureHistoryWrite: captureOutputHistoryWrite,
        beforeInterrupt(sessionId, keepGoal) {
          deps.userTurnInterrupted?.(sessionId);
          (keepGoal ? notifyRunInterrupted : notifyRunStopRequested)(sessionId);
        },
        createMainToolDispatch: createExternalMainToolDispatch,
      },
      nativeRuntimePolicy,
    );
  }
}
