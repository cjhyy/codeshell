import { PrivateHostPeer, type PrivatePort } from "../native-peer.js";
import { createExternalRuntimeCommands } from "./external-runtime-commands.js";
import type { ExternalRuntimeLifecycle } from "../../main/external-runtime-lifecycle.js";
import type { ExternalRuntimeMainCallbackPort } from "../../main/external-runtime-main-callbacks.js";

/** Global lifecycle control, bound only to Main's private connection. Provider and renderer
 * channels have their own narrower method tables. */
export function serveExternalRuntimeControl(
  port: PrivatePort,
  create: (callbacks: ExternalRuntimeMainCallbackPort) => ExternalRuntimeLifecycle,
) {
  let commands: ReturnType<typeof createExternalRuntimeCommands> | undefined;
  let unsubscribe: (() => void) | undefined;
  let service: ExternalRuntimeLifecycle | undefined;
  const settled = Promise.withResolvers<void>();
  const peer = new PrivateHostPeer(
    port,
    async (method, args, signal) => {
      if (!commands || !Object.hasOwn(commands.methods, method) || !Array.isArray(args))
        throw Error("Unknown external runtime command");
      signal.throwIfAborted();
      const fn = commands.methods[method as keyof typeof commands.methods];
      try {
        return { ok: true, value: await Reflect.apply(fn, undefined, args) };
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (typeof code !== "string" || !/^[A-Z][A-Z_0-9]{0,95}$/.test(code)) throw error;
        return { ok: false, message: error instanceof Error ? error.message : String(error), code };
      }
    },
    () => {
      unsubscribe?.();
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
    });
    commands = createExternalRuntimeCommands(service);
    unsubscribe = service.subscribeViews((sessionId, view) =>
      peer.notify("view", { sessionId, view }),
    );
  } catch (error) {
    peer.close();
    throw error;
  }
  return {
    close() {
      peer.close();
      return settled.promise;
    },
  };
}
