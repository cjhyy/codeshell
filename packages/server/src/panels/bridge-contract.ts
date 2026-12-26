import { CONTRACTS } from "@cjhyy/code-shell-core";
import { processLimits } from "./process-state.js";

export const panelRuntimeApiVersion = CONTRACTS.panelApi;
export const panelProcessMethods = [
  "process.find",
  "process.info",
  "process.resolveEntry",
  "process.spawn",
  "process.get",
  "process.cancel",
  "process.write",
  "process.end",
  "filesystem.getKnownDirectory",
  "filesystem.pickDirectory",
  "filesystem.restoreDirectory",
  "filesystem.openDirectory",
];
export const panelResourceMethods = [
  "resources.list",
  "resources.get",
  "resources.read",
  "resources.upload.begin",
  "resources.upload.write",
  "resources.upload.get",
  "resources.upload.finish",
  "resources.upload.cancel",
  "resources.materialize",
  "resources.capture",
  "resources.references.create",
  "resources.references.get",
  "resources.references.relink",
  "resources.references.forget",
];
export const panelToolJobMethods = [
  "tasks.start",
  "tasks.list",
  "tasks.get",
  "tasks.find",
  "tasks.cancel",
  "tasks.retry",
  "tasks.queue.get",
  "tasks.queue.set",
];

export const panelBridgeLimits = Object.freeze({
  maxParamsBytes: 64 * 1024,
  maxResultBytes: 256 * 1024,
  rateWindowMs: 10000,
  maxCallsPerWindow: 30,
  maxTransferCallsPerWindow: 512,
  callTimeoutMs: 15000,
  consentTimeoutMs: 30 * 60 * 1000,
});
export type PanelBridgeErrorCode =
  | "PERMISSION_DENIED"
  | "REVOKED"
  | "SESSION_CHANGED"
  | "NOT_SUPPORTED"
  | "RATE_LIMITED"
  | "PARAMS_TOO_LARGE"
  | "RESULT_TOO_LARGE"
  | "TIMEOUT"
  | "INVALID_ARGUMENT"
  | "OPERATION_FAILED"
  | "SERVICE_CAPACITY"
  | "SERVICE_CONFIG_CONFLICT"
  | "SERVICE_REVISION_CONFLICT"
  | "SERVICE_REQUEST_KEY_CONFLICT";
export class PanelBridgeError extends Error {
  constructor(
    readonly code: PanelBridgeErrorCode,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "PanelBridgeError";
  }
}
/**
 * What says whether a panel may run here cannot be read right now. That is not a refusal: start
 * nothing new, but leave alone what was already allowed and what the user has set.
 */
export class PanelAuthorityUnreadableError extends PanelBridgeError {
  constructor(message: string) {
    super("OPERATION_FAILED", message);
    this.name = "PanelAuthorityUnreadableError";
  }
}
/** For what was already allowed: `check` ends it by refusing, not by being unable to tell. */
export function notRefused(check: () => boolean): boolean {
  try {
    return check();
  } catch (error) {
    if (error instanceof PanelAuthorityUnreadableError) return true;
    throw error;
  }
}
/** IPC otherwise strips custom Error properties. Only the preload unwraps this envelope. */
export function panelBridgeFailure(error: unknown) {
  return {
    __codeshellPanelError: {
      code: error instanceof PanelBridgeError ? error.code : "OPERATION_FAILED",
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof PanelBridgeError && error.retryAfterMs !== undefined
        ? { retryAfterMs: error.retryAfterMs }
        : {}),
    },
  };
}
export function panelRuntimeCapabilities(input: {
  process: boolean;
  cookieProcess?: boolean;
  resources?: unknown;
  tasks?: unknown;
  limits?: Partial<Record<keyof typeof panelBridgeLimits, number>>;
}) {
  return {
    bridge: { ...panelBridgeLimits, ...input.limits, structuredErrors: true },
    errors: [
      "PERMISSION_DENIED",
      "REVOKED",
      "SESSION_CHANGED",
      "NOT_SUPPORTED",
      "RATE_LIMITED",
      "PARAMS_TOO_LARGE",
      "RESULT_TOO_LARGE",
      "TIMEOUT",
      "INVALID_ARGUMENT",
      "OPERATION_FAILED",
    ],
    ...(input.process
      ? {
          process: {
            ...processLimits,
            ...(input.cookieProcess ? { cookieCredentials: true } : {}),
          },
        }
      : {}),
    ...(input.resources
      ? {
          resources: {
            ...(input.resources as Record<string, unknown>),
            materialize: input.process,
            capture: input.process,
            ...((input.resources as Record<string, unknown>).externalReferences
              ? { createReferences: input.process }
              : {}),
          },
        }
      : {}),
    ...(input.tasks ? { tasks: input.tasks } : {}),
  };
}
