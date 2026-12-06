import { withUsageOwner, type UsageOwner } from "../cost-ledger/context.js";
import { isTruncatedStop } from "../llm/stop-reason.js";
import { withModelTraceContext } from "../model-traces/context.js";
import type { SessionManager } from "../session/session-manager.js";
import type { SessionMessageRouter } from "../session/session-message.js";
import type { ToolContext } from "../tool-system/context.js";
import type { SessionState, TokenUsage } from "../types.js";
import type { EngineLlmClient } from "./auxiliary-pipeline.js";
import { createNativePluginSessionReader } from "./native-plugin-sessions.js";
import { createNativePluginSessionInjector } from "./native-plugin-session-injection.js";

const MAX_PLUGIN_MODEL_OUTPUT_TOKENS = 1_024;

export function createNativePluginRunServices(
  input: Parameters<typeof createNativePluginModelCaller>[0] & {
    manager: SessionManager;
    source: SessionState;
    hiddenKinds: readonly { key: string }[];
    isProfileCurrent?: () => boolean;
    router?: SessionMessageRouter;
    nativePluginId?: string;
  },
): Pick<ToolContext, "completePluginModel" | "pluginSessions" | "injectPluginSession"> {
  const session = { ...input, hiddenKinds: input.hiddenKinds.map(({ key }) => key) };
  return {
    completePluginModel: createNativePluginModelCaller(input),
    pluginSessions: createNativePluginSessionReader(session),
    injectPluginSession: createNativePluginSessionInjector(session),
  };
}

export function createNativePluginModelCaller(input: {
  owner: UsageOwner;
  clients: Record<"main" | "aux", Pick<EngineLlmClient, "createMessage">>;
  recordUsage: (usage: TokenUsage) => void;
}): NonNullable<ToolContext["completePluginModel"]> {
  return async (pluginId, request, signal) => {
    const { owner, clients, recordUsage } = input;
    const source = `plugin:${pluginId}`;
    const purpose = "plugin";
    signal.throwIfAborted();
    const result = await withModelTraceContext(
      { source, purpose, sessionId: owner.sessionId, runId: owner.runId },
      () =>
        withUsageOwner({ ...owner, source, purpose }, () =>
          clients[request.model].createMessage({
            systemPrompt: request.system ?? "",
            messages: request.messages,
            tools: [],
            maxTokens: MAX_PLUGIN_MODEL_OUTPUT_TOKENS,
            stream: false,
            billingEnabled: true,
            requestVisible: false,
            usagePurpose: purpose,
            reasoning: { mode: "off" },
            signal,
          }),
        ),
    );
    if (result.usage) recordUsage(result.usage);
    signal.throwIfAborted();
    return { text: result.text, truncated: isTruncatedStop(result.stopReason) };
  };
}
