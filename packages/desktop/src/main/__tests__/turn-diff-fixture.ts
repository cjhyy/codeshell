import {
  Engine,
  LLMClientBase,
  registerProvider,
  type CreateMessageOptions,
  type LLMResponse,
  type StreamEvent,
} from "@cjhyy/code-shell-core";
import { defaultSandboxConfig } from "@cjhyy/code-shell-core/internal";
import { createCodingModule } from "@cjhyy/code-shell-capability-coding/capability";

/** A real Write and real transcript/journal, with only model and Host decisions scripted. */
export async function captureTurn(
  cwd: string,
  sessionId: string,
  options: {
    active?: { root: string; branch: string };
    content?: string;
    path?: string;
    authorize?: () => boolean;
    injected?: boolean;
    replayOnly?: boolean;
  } = {},
) {
  if (
    !process.env.CODE_SHELL_TEST_HOME ||
    process.env.CODE_SHELL_TEST_HOME !== process.env.CODE_SHELL_HOME
  )
    throw new Error("isolated HOME required");
  const provider = "turn-fixture-" + crypto.randomUUID();
  let sent = false,
    loaded = false;
  class Scripted extends LLMClientBase {
    protected initClient() {}
    async createMessage(request: CreateMessageOptions): Promise<LLMResponse> {
      if (sent || options.replayOnly || !request.tools?.length)
        return { text: "done", toolCalls: [], stopReason: "stop" };
      if (!loaded && !request.tools.some((tool) => tool.name === "Write")) {
        loaded = true;
        return {
          text: "",
          stopReason: "tool_use",
          toolCalls: [
            { id: crypto.randomUUID(), toolName: "ToolSearch", args: { query: "select:Write" } },
          ],
        };
      }
      sent = true;
      return {
        text: "",
        stopReason: "tool_use",
        toolCalls: [
          {
            id: crypto.randomUUID(),
            toolName: "Write",
            args: {
              file_path: options.path ?? "same.txt",
              content: options.content ?? "original patch\n",
            },
          },
        ],
      };
    }
  }
  registerProvider(provider, Scripted);
  const engine = new Engine({
    modules: [createCodingModule()],
    llm: { provider, model: "fixture", apiKey: "fixture" } as never,
    cwd,
    projectTrusted: true,
    permissionMode: "bypassPermissions",
    preset: "terminal-coding",
    settingsScope: "isolated",
    sandbox: defaultSandboxConfig("off"),
    workspaceBridge: {
      async switch() {
        throw new Error("unexpected workspace switch");
      },
      async resolve() {
        return { cwd, projectTrusted: options.authorize?.() ?? true };
      },
    },
  });
  const events: StreamEvent[] = [];
  try {
    if (options.active) {
      const { root, branch } = options.active;
      const manager = engine.getSessionManager();
      manager.create(cwd, "fixture", provider, sessionId);
      manager.setSessionWorkspace(sessionId, {
        root,
        kind: "worktree",
        worktree: { path: root, branch, baseRef: "main", createdBy: "codeshell" },
      });
    }
    const result = await engine.run("Write the file", {
      sessionId,
      injected: options.injected,
      clientMessageId: crypto.randomUUID(),
      onStream: (event) => {
        events.push(event);
      },
    });
    if (result.reason !== "completed") throw new Error(result.reason);
    const snapshots = events.filter((event) => event.type === "turn_diff");
    if (!snapshots.length)
      throw new Error(
        "missing snapshot: " + JSON.stringify(events.filter((e) => e.type === "tool_result")),
      );
    return snapshots;
  } finally {
    await engine.dispose();
  }
}
