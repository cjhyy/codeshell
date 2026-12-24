import { installExternalRuntimeLog } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { dlog } from "./desktop-logger.js";

/** Call once per process, before any capability service starts. */
export function installCapabilityLogs(): void {
  installExternalRuntimeLog(dlog);
}
