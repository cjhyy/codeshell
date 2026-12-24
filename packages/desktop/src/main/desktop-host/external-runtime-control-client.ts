import {
  externalRuntimeRpcRoute,
  type CallExternalRuntime,
  type ExternalRuntimeReply,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import {
  isBackgroundWorkChange,
  reportBackgroundWorkChange,
} from "@cjhyy/code-shell-core/internal";
import type { ExternalRuntimeStartRequest } from "../external-runtime-lifecycle.js";
import type { ExternalRuntimeMethods } from "../../host/composition/external-runtime-commands.js";
import { PrivateHostPeer, type PrivatePort } from "../../host/native-peer.js";
import { record } from "../../shared/external-runtime-port.js";
import {
  createExternalRuntimeControl,
  type ExternalRuntimeMirror,
  type ExternalRuntimeControl,
  type ExternalRuntimeSessionView,
} from "../external-runtime-control.js";
import { ExternalRuntimeMainCallbacks } from "../external-runtime-main-callbacks.js";

/** Main retains authorization closures, the exact owner mirror and local workspace edits. */
export function connectExternalRuntimeControl(
  port: PrivatePort,
  callServer: CallExternalRuntime,
  epoch: number,
  enabled: () => boolean,
  mirror: ExternalRuntimeMirror,
  disconnected: () => void,
  beforeInterrupt?: (sessionId: string, keepGoal: boolean) => void,
  prepareStart?: (
    request: ExternalRuntimeStartRequest,
    signal: AbortSignal,
  ) => Promise<{ id: string; close(): void }>,
  changed?: (sessionId: string, active: boolean, ownerId?: number) => void,
  goalRead?: (sessionId: string) => void,
) {
  const activeOwners = new Map<string, number | undefined>();
  const lifetime = new AbortController();
  const callbacks = new ExternalRuntimeMainCallbacks();
  const peer = new PrivateHostPeer(
    port,
    async (method, token, signal) => {
      signal.throwIfAborted();
      if (method === "view/synchronized" && token === null) return;
      if (
        method === "run/interrupt" &&
        record(token) &&
        typeof token.sessionId === "string" &&
        typeof token.keepGoal === "boolean" &&
        beforeInterrupt
      )
        return beforeInterrupt(token.sessionId, token.keepGoal);
      if (typeof token !== "string") throw Error("Missing external runtime callback token");
      if (method === "start/authorize") await callbacks.authorizeStart(token);
      else if (method === "input/authorize") await callbacks.authorizeInput(token);
      else throw Error("Unknown Main lifecycle callback");
      signal.throwIfAborted();
    },
    () => {
      lifetime.abort(Error("Private Host service unavailable"));
      mirror.clear();
      for (const [id, owner] of activeOwners) changed?.(id, false, owner);
      activeOwners.clear();
      disconnected();
    },
    (method, input) => {
      if (method === "goal/readObserved" && typeof input === "string") goalRead?.(input);
      if (method === "background/changed" && isBackgroundWorkChange(input))
        reportBackgroundWorkChange(input.kind, input.workId, input);
      if (
        method === "session/state" &&
        record(input) &&
        typeof input.sessionId === "string" &&
        typeof input.active === "boolean" &&
        (input.ownerId === undefined || typeof input.ownerId === "number")
      ) {
        if (input.active) activeOwners.set(input.sessionId, input.ownerId);
        else activeOwners.delete(input.sessionId);
        changed?.(input.sessionId, input.active, input.ownerId);
      }
      if (method === "input/accepted") callbacks.observeInputAccepted(input);
      if (method === "view" && record(input) && typeof input.sessionId === "string")
        mirror.apply(input.sessionId, input.view as ExternalRuntimeSessionView | undefined);
    },
  );
  let connectionId: Promise<string> | undefined;
  async function invoke<K extends keyof ExternalRuntimeMethods>(
    method: K,
    ...args: Parameters<ExternalRuntimeMethods[K]>
  ): Promise<Awaited<ReturnType<ExternalRuntimeMethods[K]>>> {
    const candidate =
      prepareStart &&
      (method === "ensure" ||
        method === "ensureContinuation" ||
        method === "lookupSubmission" ||
        method === "prepareSubmission")
        ? await prepareStart(args[0] as ExternalRuntimeStartRequest, lifetime.signal)
        : undefined;
    try {
      lifetime.signal.throwIfAborted();
      const route = externalRuntimeRpcRoute(method);
      const reply = route
        ? await callServer(
            route,
            {
              connectionId: await (connectionId ??= peer.call<string>(
                "connection/id",
                null,
                lifetime.signal,
              )),
              method,
              args,
              ...(candidate && { scopeId: candidate.id }),
            },
            lifetime.signal,
          )
        : await peer.call<ExternalRuntimeReply>(method, args, lifetime.signal);
      if (!reply.ok) throw Object.assign(new Error(reply.message), { code: reply.code });
      return reply.value as Awaited<ReturnType<ExternalRuntimeMethods[K]>>;
    } catch (error) {
      candidate?.close();
      throw error;
    }
  }
  const control: ExternalRuntimeControl = {
    ...createExternalRuntimeControl(epoch, enabled, invoke, callbacks),
    ...(prepareStart && {
      hostedBackground: {
        list: () => invoke("listHostedBackground"),
        cancel: (request) => invoke("cancelHostedBackground", request),
      },
    }),
  };
  return { control, close: () => peer.close() };
}
