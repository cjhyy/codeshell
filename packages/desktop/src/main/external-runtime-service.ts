import { notifyRunInterrupted, notifyRunStopRequested } from "./run-stop-signals.js";
import { captureOutputHistoryWrite } from "./session-output-history-lease.js";
import {
  createExternalMainToolDispatch,
  ExternalRuntimeLifecycle,
  type ExternalRuntimeServiceDeps,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { runProofAutoApproves } from "@cjhyy/code-shell-host/session-v2";
import { createDesktopRuntimeLaunchResolver } from "./runtime-launch-environment.js";
import { desktopExternalRuntimeMimi } from "./external-runtime-mimi-tools.js";
import { nativeRuntimePolicy } from "./external-runtime-computer-use.js";

export {
  EXTERNAL_RUNTIME_CONFIGURATION_LOCKED,
  type DesktopExternalRuntimeTurnInput,
  type ExternalRuntimeStartRequest,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
export type {
  ExternalRuntimeServiceDeps,
  ExternalRuntimeBackgroundWorkDelivery,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";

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
