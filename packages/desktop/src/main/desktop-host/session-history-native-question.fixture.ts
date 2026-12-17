import {
  type EngineConfig,
  LLMClientBase,
  registerProvider,
  type CreateMessageOptions,
} from "@cjhyy/code-shell-core";

// The model emits only protocol fields. Dispatch, journaling and
// the host's first-page read use production code.
class QuestionClient extends LLMClientBase {
  protected initClient(): void {}
  async createMessage(options: CreateMessageOptions) {
    const calls = options.messages
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .flatMap((b) => (b.type === "tool_result" ? [b.tool_use_id] : []));
    const direct = options.tools?.some((tool) => tool.name === this.model);
    const args = { question: "choose" };
    const call =
      !options.stream || calls.includes("native-call")
        ? undefined
        : direct
          ? { id: "native-call", toolName: this.model, args }
          : calls.includes("discover")
            ? { id: "native-call", toolName: "CallTool", args: { name: this.model, args } }
            : { id: "discover", toolName: "ToolSearch", args: { query: "select:" + this.model } };
    return {
      text: call ? "" : "finished",
      toolCalls: call ? [call] : [],
      stopReason: call ? "tool_use" : "stop",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
  }
}
registerProvider("open-question-fixture", QuestionClient);
export function questionConfig(
  cwd: string,
  sessionStorageDir: string,
  model: string,
): EngineConfig {
  return {
    llm: { provider: "open-question-fixture", model, apiKey: "synthetic" } as never,
    cwd,
    sessionStorageDir,
    settingsScope: "isolated",
    headless: false,
    enabledBuiltinTools: ["ToolSearch", "AskUserQuestion", "AskUserQuestionAsync"],
    maxTurns: 4,
    behaviorProfiles: [
      {
        id: "fixture",
        disableSessionTitle: true,
        disableHooks: true,
        disableInstructions: true,
        disableMemoryContext: true,
        disableCapabilityContext: true,
        disableSourcesContext: true,
        disableMcp: true,
      },
    ],
  };
}
