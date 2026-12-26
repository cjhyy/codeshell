import { installExternalRuntimeLog } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import {
  installMimiLog,
  installStateTroubleListener,
  type StateTrouble,
} from "@cjhyy/code-shell-pet/host";
import { dlog } from "./desktop-logger.js";

/**
 * Call once per process, before any capability service starts. `tellOwner`
 * passes on a state file that only the owner can put right; Main shows it.
 */
export function installCapabilityLogs(tellOwner?: (trouble: StateTrouble) => void): void {
  installExternalRuntimeLog(dlog);
  installMimiLog(dlog);
  installStateTroubleListener(tellOwner);
}
