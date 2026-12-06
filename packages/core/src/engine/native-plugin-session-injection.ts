import type { SessionMessageRouter } from "../session/session-message.js";
import type { ToolContext } from "../tool-system/context.js";
import {
  createNativePluginSessionScope,
  type NativePluginSessionScopeOptions,
} from "./native-plugin-sessions.js";

const MAX_INJECTIONS_PER_RUN = 16;

export function createNativePluginSessionInjector(
  input: NativePluginSessionScopeOptions & {
    router?: SessionMessageRouter;
    nativePluginId?: string;
  },
): NonNullable<ToolContext["injectPluginSession"]> {
  const scope = createNativePluginSessionScope(input);
  const { router, source } = input;
  let requests = 0;
  let wakeRequested = false;
  return async (plugin, request, signal, assertAuthorized) => {
    if (!router) throw new Error("SESSION_REQUIRED");
    const sessionId = request.sessionId ?? source.sessionId;
    const wake = request.wake === true;
    if (wake && input.nativePluginId) throw new Error("PERMISSION_DENIED");
    if (requests >= MAX_INJECTIONS_PER_RUN || (wake && wakeRequested))
      throw new Error("RATE_LIMITED");
    const assertAdmission = () => {
      signal.throwIfAborted();
      assertAuthorized();
      scope.checkSource();
    };
    assertAdmission();
    const target = scope.checkTarget(sessionId, true);
    requests++;
    if (wake) wakeRequested = true;
    const receipt = await router({
      sourceSessionId: source.sessionId,
      target: { sessionId, workspaceRoot: target.cwd, title: target.title ?? sessionId },
      message: `[Plugin ${plugin.name}]\n${request.text}`,
      signal,
      catalog: [],
      nativePlugin: {
        id: plugin.id,
        wake,
        assertAuthorized: assertAdmission,
        assertTarget: () => {
          scope.checkTarget(sessionId, true);
        },
      },
    });
    if (!receipt) throw new Error("OPERATION_FAILED");
    return { sessionId, messageId: receipt.messageId, status: wake ? receipt.status : "recorded" };
  };
}
