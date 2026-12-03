import {
  ExternalRuntimeApprovals,
  type ExternalApprovalEvent,
} from "./external-runtime-approvals.js";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import { ActivityHistoryWorker } from "./activity-history-worker-client.js";
import { ExternalRuntimeMemory } from "./external-runtime-memory.js";
import {
  ExternalRuntimeService,
  type ExternalRuntimeServiceDeps,
} from "./external-runtime-service.js";
import {
  ExternalRuntimeMirror,
  inProcessControl,
  type ExternalRuntimeControl,
} from "./external-runtime-control.js";
import { ExternalRuntimeMainCallbacks } from "./external-runtime-main-callbacks.js";
import { dlog } from "./desktop-logger.js";
import type { DesktopModule } from "./desktop-shutdown.js";
import { installBrowserHostHooks } from "./browser-runtime/host-hooks.js";

export interface ExternalRuntimeModuleOptions {
  hosted?(
    epoch: number,
    mirror: ExternalRuntimeMirror,
    approvals: ExternalRuntimeApprovals,
    disconnected: () => void,
  ): { control: ExternalRuntimeControl; close(): void };
  memoryInference?: NonNullable<ConstructorParameters<typeof ExternalRuntimeMemory>[0]>["infer"];
  approvals: ConstructorParameters<typeof ExternalRuntimeApprovals>[0];
  service: Omit<
    ExternalRuntimeServiceDeps,
    "memory" | "requestApproval" | "cancelApprovals" | "mainCallbacks"
  >;
}

interface ExternalRuntimeModule extends DesktopModule {
  readonly service: ExternalRuntimeService | null;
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
  let service: ExternalRuntimeService | null = null;
  let memoryReader: ActivityHistoryWorker | undefined;
  let control: ExternalRuntimeControl | null = null;
  let unsubscribeViews: (() => void) | undefined;
  let connectHosted: (() => void) | undefined;
  let hosted: ReturnType<NonNullable<ExternalRuntimeModuleOptions["hosted"]>> | undefined;
  let epoch = 0;
  const mirror = new ExternalRuntimeMirror();
  let approvals: ExternalRuntimeApprovals | null = null;
  const approvalListeners = new Set<(event: ExternalApprovalEvent) => void>();
  return {
    name: "external-runtime",
    get service() {
      return service;
    },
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
      if (deps.hosted) {
        const open = deps.hosted;
        connectHosted = () => {
          const connectionEpoch = ++epoch;
          hosted = open(connectionEpoch, mirror, runtimeApprovals, () => {
            if (epoch !== connectionEpoch) return;
            control = null;
            hosted = undefined;
          });
          control = hosted.control;
        };
        return;
      }
      const callbacks = new ExternalRuntimeMainCallbacks();
      const reader = new ActivityHistoryWorker({ sessionsDir: sessionsRoot() });
      memoryReader = reader;
      service = new ExternalRuntimeService({
        ...deps.service,
        readMemoryIndex:
          deps.service.readMemoryIndex ?? ((input) => reader.externalMemoryIndex(input)),
        mainCallbacks: callbacks,
        memory: new ExternalRuntimeMemory({
          infer: deps.memoryInference,
          featureFlags: deps.service.featureFlags,
        }),
        requestApproval: (sessionId, request, approvalOptions) =>
          runtimeApprovals.request(sessionId, request, approvalOptions),
        cancelApprovals: (sessionId) => runtimeApprovals.cancelSession(sessionId),
      });
      unsubscribeViews = service.subscribeViews((sessionId, view) => mirror.apply(sessionId, view));
      control = inProcessControl(service, ++epoch, mirror, callbacks);
    },
    dispose() {
      // Stop captured children before clearing the publicly reachable service, as Main did.
      // The service retains its approval callbacks until its sessions finish closing.
      connectHosted = undefined;
      const connection = hosted;
      hosted = undefined;
      const reader = memoryReader;
      memoryReader = undefined;
      const shutdown = connection
        ? connection.control.stopAll().finally(() => connection.close())
        : service?.stopAll().finally(() => reader?.close());
      service = null;
      control = null;
      // Main stops seeing the runtimes as soon as the service is unreachable,
      // as when `service` itself went null.
      unsubscribeViews?.();
      unsubscribeViews = undefined;
      mirror.clear();
      installBrowserHostHooks(undefined);
      return shutdown;
    },
  };
}
