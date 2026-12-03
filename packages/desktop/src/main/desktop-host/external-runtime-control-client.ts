import type { ExternalRuntimeMethods } from "../../host/composition/external-runtime-commands.js";
import { PrivateHostPeer, type PrivatePort } from "../../host/native-peer.js";
import { record } from "../../shared/external-runtime-port.js";
import {
  createExternalRuntimeControl,
  type ExternalRuntimeMirror,
  type ExternalRuntimeSessionView,
} from "../external-runtime-control.js";
import { ExternalRuntimeMainCallbacks } from "../external-runtime-main-callbacks.js";

type Reply<T> = { ok: true; value: T } | { ok: false; message: string; code: string };

/** Main retains authorization closures, the exact owner mirror and local workspace edits. */
export function connectExternalRuntimeControl(
  port: PrivatePort,
  epoch: number,
  enabled: () => boolean,
  mirror: ExternalRuntimeMirror,
  disconnected: () => void,
) {
  const callbacks = new ExternalRuntimeMainCallbacks();
  const peer = new PrivateHostPeer(
    port,
    async (method, token, signal) => {
      signal.throwIfAborted();
      if (typeof token !== "string") throw Error("Missing external runtime callback token");
      if (method === "start/authorize") await callbacks.authorizeStart(token);
      else if (method === "input/authorize") await callbacks.authorizeInput(token);
      else throw Error("Unknown Main lifecycle callback");
      signal.throwIfAborted();
    },
    () => {
      mirror.clear();
      disconnected();
    },
    (method, input) => {
      if (method === "input/accepted" && typeof input === "string") callbacks.inputAccepted(input);
      if (method === "view" && record(input) && typeof input.sessionId === "string")
        mirror.apply(input.sessionId, input.view as ExternalRuntimeSessionView | undefined);
    },
  );
  async function invoke<K extends keyof ExternalRuntimeMethods>(
    method: K,
    ...args: Parameters<ExternalRuntimeMethods[K]>
  ): Promise<Awaited<ReturnType<ExternalRuntimeMethods[K]>>> {
    const reply = await peer.call<Reply<Awaited<ReturnType<ExternalRuntimeMethods[K]>>>>(
      method,
      args,
    );
    if (!reply.ok) throw Object.assign(new Error(reply.message), { code: reply.code });
    return reply.value;
  }
  const control = createExternalRuntimeControl(epoch, enabled, invoke, callbacks);
  return { control, close: () => peer.close() };
}
