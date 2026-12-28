import { acquireGatewayInstanceLock, type GatewayInstanceLease } from "@cjhyy/code-shell-chat";
import { currentProcessMark, processMarkStatus } from "@cjhyy/code-shell-core/internal";

/** The Gateway lock, with process start values: a crashed Desktop's reused pid is not an owner. */
export function acquireDesktopGatewayLock(path: string, owner: string): GatewayInstanceLease {
  return acquireGatewayInstanceLock(path, owner, {
    current: currentProcessMark,
    status: processMarkStatus,
  });
}
