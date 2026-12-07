import { join } from "node:path";
import { logger } from "../logging/logger.js";
import type { SessionManager } from "../session/session-manager.js";
import type { RouteSessionMessageInput } from "../session/session-message.js";
import { assertSafeSessionId } from "../session/session-paths.js";
import { Transcript } from "../session/transcript.js";
import type { Message, StreamEvent } from "../types.js";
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

/**
 * Record a plugin message as conversation text without admitting a model turn.
 * Call only at a run boundary; the loaded Session's next run sees it too.
 */
export function recordNativePluginSessionMessage(
  engine: {
    getSessionManager(): SessionManager;
    appendCachedSessionMessage(sessionId: string, message: Message): void;
  },
  input: RouteSessionMessageInput,
  messageId: string,
): void {
  const { message, nativePlugin } = input;
  if (!nativePlugin) throw new Error("SESSION_REQUIRED");
  const { sessionId } = input.target;
  assertSafeSessionId(sessionId);
  let appended = false;
  Transcript.withTailForAppend(
    join(engine.getSessionManager().getStorageDir(), sessionId, "transcript.jsonl"),
    (transcript) => {
      if (transcript.hasClientMessageId(messageId)) return;
      transcript.appendMessage("user", message, {
        clientMessageId: messageId,
        // Plugin text is data from the plugin, never the user's own input.
        authority: "agent",
        source: "native-plugin",
        nativePluginId: nativePlugin.id,
      });
      appended = true;
    },
    undefined,
    { requireExisting: true },
  );
  if (appended) engine.appendCachedSessionMessage(sessionId, { role: "user", content: message });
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
      ...(input.nativePlugin ? { clientMessageId: messageId, authority: "agent" as const } : {}),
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
