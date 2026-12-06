import { join } from "node:path";
import { logger } from "../logging/logger.js";
import type { SessionManager } from "../session/session-manager.js";
import type { RouteSessionMessageInput } from "../session/session-message.js";
import { assertSafeSessionId } from "../session/session-paths.js";
import { Transcript } from "../session/transcript.js";
import type { StreamEvent } from "../types.js";
import { canonicalKey } from "../workspace/canonical-key.js";

export function assertNativePluginSessionStorage(
  source: SessionManager | undefined,
  target: SessionManager,
  sessionId: string,
): void {
  if (
    !source ||
    canonicalKey(source.getStorageDir()) !== canonicalKey(target.getStorageDir()) ||
    !target.exists(sessionId)
  )
    throw new Error("SESSION_UNAVAILABLE");
}

/** Record a plugin message as conversation text without admitting a model turn. */
export function recordNativePluginSessionMessage(
  manager: SessionManager,
  input: RouteSessionMessageInput,
  messageId: string,
): void {
  const { message, nativePlugin } = input;
  if (!nativePlugin) throw new Error("SESSION_REQUIRED");
  const { sessionId } = input.target;
  assertSafeSessionId(sessionId);
  Transcript.withTailForAppend(
    join(manager.getStorageDir(), sessionId, "transcript.jsonl"),
    (transcript) => {
      if (transcript.hasClientMessageId(messageId)) return;
      transcript.appendMessage("user", message, {
        clientMessageId: messageId,
        source: "native-plugin",
        nativePluginId: nativePlugin.id,
      });
    },
    undefined,
    { requireExisting: true },
  );
}

export function publishRoutedSessionMessage(
  input: RouteSessionMessageInput,
  messageId: string,
  publish: (event: StreamEvent) => void,
): void {
  try {
    publish({
      type: "session_user_message",
      text: input.message,
      ...(input.nativePlugin ? { clientMessageId: messageId } : {}),
    });
  } catch (error) {
    if (!input.nativePlugin) throw error;
    logger.warn("native_plugin.session_message_observation_failed", { messageId });
  }
}

export function createNativePluginWakeOptions(
  plugin: NonNullable<RouteSessionMessageInput["nativePlugin"]>,
  messageId: string,
  targetAvailable: () => boolean,
) {
  const assertCanStart = () => {
    if (!targetAvailable()) throw new Error("SESSION_UNAVAILABLE");
    plugin.assertTarget();
  };
  return {
    assertCanStart,
    clientMessageId: messageId,
    modelTraceSource: `plugin:${plugin.id}`,
    nativePluginId: plugin.id,
  };
}
