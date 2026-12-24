import {
  ExternalRuntimeApprovals,
  type ExternalApprovalEvent,
} from "./external-runtime-approvals.js";
import {
  ExternalRuntimeMirror,
  type ExternalRuntimeControl,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { dlog } from "./desktop-logger.js";
import type { DesktopModule } from "./desktop-shutdown.js";
import { installBrowserHostHooks } from "./browser-runtime/host-hooks.js";

/**
 * What a runtime start may use of the approval router: every prompt it raises
 * goes through `forRuntime`, so the approval log names its runtime and workspace.
 */
export type HostedRuntimeApprovals = Pick<ExternalRuntimeApprovals, "forRuntime" | "cancelSession">;

export interface ExternalRuntimeModuleOptions {
  hosted(
    epoch: number,
    mirror: ExternalRuntimeMirror,
    approvals: HostedRuntimeApprovals,
    disconnected: () => void,
  ): { control: ExternalRuntimeControl; close(): void };
  approvals: ConstructorParameters<typeof ExternalRuntimeApprovals>[0];
}

interface ExternalRuntimeModule extends DesktopModule {
  /** Async operations; null until started. Its `epoch` changes on every start. */
  readonly control: ExternalRuntimeControl | null;
  /** Synchronous state Main reads; one instance for the module's lifetime. */
  readonly mirror: ExternalRuntimeMirror;
  readonly approvals: ExternalRuntimeApprovals | null;
  /**
   * Hear every approval prompt appear and retire, from the current router and
   * any later one (the module may start after the listener subscribes).
   */
  subscribeApprovals(listener: (event: ExternalApprovalEvent) => void): () => void;
}

/**
 * Own the external runtime domain without starting it during module registration.
 * Main supplies the authority callbacks when the first window has created its bridge.
 */
export function createExternalRuntimeModule(
  options: () => ExternalRuntimeModuleOptions,
): ExternalRuntimeModule {
  let control: ExternalRuntimeControl | null = null;
  let connectHosted: (() => void) | undefined;
  let hosted: ReturnType<ExternalRuntimeModuleOptions["hosted"]> | undefined;
  let epoch = 0;
  const mirror = new ExternalRuntimeMirror();
  let approvals: ExternalRuntimeApprovals | null = null;
  const approvalListeners = new Set<(event: ExternalApprovalEvent) => void>();
  return {
    name: "external-runtime",
    get control() {
      if (!control) connectHosted?.();
      return control;
    },
    mirror,
    get approvals() {
      return approvals;
    },
    subscribeApprovals(listener) {
      // A wrapper per subscription, so subscribing one listener twice is two subscriptions.
      const entry = (event: ExternalApprovalEvent) => listener(event);
      approvalListeners.add(entry);
      return () => approvalListeners.delete(entry);
    },
    start() {
      const deps = options();
      const runtimeApprovals = new ExternalRuntimeApprovals(deps.approvals);
      // One observer for every listener, present and later; each is isolated.
      runtimeApprovals.subscribe((event) => {
        for (const listener of [...approvalListeners]) {
          try {
            listener(event);
          } catch (error) {
            dlog("external-runtime", "approval.observer_failed", {
              requestId: event.requestId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      });
      approvals = runtimeApprovals;
      installBrowserHostHooks({
        ownerWebContentsId: deps.approvals.ownerWebContentsId,
      });
      connectHosted = () => {
        const connectionEpoch = ++epoch;
        hosted = deps.hosted(connectionEpoch, mirror, runtimeApprovals, () => {
          if (epoch !== connectionEpoch) return;
          control = null;
          hosted = undefined;
        });
        control = hosted.control;
      };
    },
    dispose() {
      connectHosted = undefined;
      ++epoch;
      const connection = hosted;
      hosted = undefined;
      control = null;
      const shutdown = connection?.control.stopAll().finally(() => connection.close());
      mirror.clear();
      installBrowserHostHooks(undefined);
      return shutdown;
    },
  };
}
