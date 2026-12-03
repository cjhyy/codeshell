import type { HostedRuntimeBackground } from "../../main/external-runtime-control.js";
import { record } from "../../shared/external-runtime-port.js";
import type { HostedExternalRuntimeScopes } from "./external-runtime-scopes.js";
import type { ExternalRuntimeStartRequest } from "../../main/external-runtime-lifecycle.js";
import { PrivateHostPeer, type PrivatePort } from "../native-peer.js";
import { createExternalRuntimeCommands } from "./external-runtime-commands.js";
import type { ExternalRuntimeLifecycle } from "../../main/external-runtime-lifecycle.js";
import type { ExternalRuntimeMainCallbackPort } from "../../main/external-runtime-main-callbacks.js";

export interface HostedExternalRuntimeCallbacks extends ExternalRuntimeMainCallbackPort {
  stateChanged(sessionId: string, active: boolean, ownerId?: number): void;
  beforeInterrupt(sessionId: string, keepGoal: boolean): Promise<void>;
}

/** Global lifecycle control, bound only to Main's private connection. Provider and renderer
 * channels have their own narrower method tables. */
export function serveExternalRuntimeControl(
  port: PrivatePort,
  create: (callbacks: HostedExternalRuntimeCallbacks) => ExternalRuntimeLifecycle,
  scopes?: Pick<HostedExternalRuntimeScopes, "withStart">,
  background?: HostedRuntimeBackground & {
    observe: typeof import("@cjhyy/code-shell-core/internal").observeBackgroundWorkChange;
  },
) {
  let commands: ReturnType<typeof createExternalRuntimeCommands> | undefined;
  let unobserve: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  let service: ExternalRuntimeLifecycle | undefined;
  const settled = Promise.withResolvers<void>();
  const peer = new PrivateHostPeer(
    port,
    async (method, input, signal) => {
      if (!commands || !Object.hasOwn(commands.methods, method))
        throw Error("Unknown external runtime command");
      signal.throwIfAborted();
      const fn = commands.methods[method as keyof typeof commands.methods];
      try {
        if (scopes && (method === "ensure" || method === "ensureContinuation")) {
          if (
            !record(input) ||
            typeof input.scopeId !== "string" ||
            !Array.isArray(input.args) ||
            input.args.length !== 1 ||
            !record(input.args[0])
          )
            throw Error("Missing external runtime start admission");
          const [request] = input.args as [ExternalRuntimeStartRequest];
          return {
            ok: true,
            value: await scopes.withStart(input.scopeId, request, async () => {
              signal.throwIfAborted();
              return Reflect.apply(fn, undefined, [request]);
            }),
          };
        }
        if (!Array.isArray(input)) throw Error("Invalid external runtime arguments");
        return { ok: true, value: await Reflect.apply(fn, undefined, input) };
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (typeof code !== "string" || !/^[A-Z][A-Z_0-9]{0,95}$/.test(code)) throw error;
        return { ok: false, message: error instanceof Error ? error.message : String(error), code };
      }
    },
    () => {
      unsubscribe?.();
      unobserve?.();
      void (async () => {
        // The writer might have disconnected between workspace/begin and workspace/end.
        await commands?.close();
        await service?.stopAll();
      })().then(settled.resolve, settled.reject);
    },
  );
  // Disconnection is asynchronous. A caller can still await close() to inspect disposal errors.
  void settled.promise.catch(() => {});
  try {
    service = create({
      authorizeStart: (token) => peer.call("start/authorize", token),
      authorizeInput: (token) => peer.call("input/authorize", token),
      inputAccepted: (token) => peer.notify("input/accepted", token),
      stateChanged: (sessionId, active, ownerId) =>
        peer.notify("session/state", { sessionId, active, ownerId }),
      beforeInterrupt: (sessionId, keepGoal) => peer.call("run/interrupt", { sessionId, keepGoal }),
    });
    commands = createExternalRuntimeCommands(service, background);
    unobserve = background?.observe((change) => peer.notify("background/changed", change));
    unsubscribe = service.subscribeViews((sessionId, view) =>
      peer.notify("view", { sessionId, view }),
    );
  } catch (error) {
    peer.close();
    throw error;
  }
  return {
    closed: settled.promise,
    close() {
      peer.close();
      return settled.promise;
    },
  };
}
