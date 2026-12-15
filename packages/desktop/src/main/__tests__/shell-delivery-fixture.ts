import {
  Engine,
  LLMClientBase,
  registerProvider,
  type CreateMessageOptions,
  type LLMResponse,
} from "@cjhyy/code-shell-core";
import { createCodingModule } from "@cjhyy/code-shell-capability-coding/capability";
import {
  backgroundShellManager as shells,
  defaultSandboxConfig,
} from "@cjhyy/code-shell-core/internal";
import type { ReviewGitDiffResult } from "../../shared/review";

// Only provider output and the approval UI are synthetic. The Engine dispatches
// Bash through the production registry, permission classifier and capability.
export async function launchShell(
  root: string,
  sessionId: string,
  behavior: "continue" | "observe_only" | "wait_for_exit",
  options: {
    command?: string;
    childFirst?: boolean;
    approve?: boolean;
    trusted?: () => boolean;
    isolated?: boolean;
    sandbox?: "off" | "seatbelt";
  } = {},
) {
  if (
    !process.env.CODE_SHELL_TEST_HOME ||
    process.env.CODE_SHELL_TEST_HOME !== process.env.CODE_SHELL_HOME
  )
    throw new Error("isolated HOME required");
  const command =
    options.command ??
    "echo shell-code > answer.ts && git add answer.ts && git commit -qm code && echo docs-only > README.md && git add README.md && git commit -qm docs";
  const provider = "shell-fixture-" + crypto.randomUUID();
  let turn = 0;
  let child: { childSessionId: string; deliveryId: string } | undefined;
  class Scripted extends LLMClientBase {
    protected initClient() {}
    async createMessage(optionsForTurn: CreateMessageOptions): Promise<LLMResponse> {
      if (!optionsForTurn.tools?.length)
        return { text: "summary", toolCalls: [], stopReason: "stop" };
      if (options.childFirst && turn < 3) {
        if (
          !turn &&
          !optionsForTurn.tools.some((t) => t.name === "Agent") &&
          !optionsForTurn.messages.some(
            (m) =>
              Array.isArray(m.content) &&
              m.content.some((b) => b.type === "tool_result" && b.tool_use_id === "load-agent"),
          )
        ) {
          return {
            text: "",
            toolCalls: [
              { id: "load-agent", toolName: "ToolSearch", args: { query: "select:Agent" } },
            ],
            stopReason: "tool_use",
          };
        }
        const step = turn++;
        if (step === 2) return { text: "done", toolCalls: [], stopReason: "stop" };
        return {
          text: "",
          toolCalls: [
            step === 0
              ? {
                  id: "child",
                  toolName: "Agent",
                  args: { description: "edit", prompt: "commit change", isolation: "worktree" },
                }
              : {
                  id: "edit",
                  toolName: "Bash",
                  args: {
                    command:
                      "echo native > native.ts && git add native.ts && git commit -qm native",
                  },
                },
          ],
          stopReason: "tool_use",
        };
      }
      const first = turn++ === (options.childFirst ? 3 : 0);
      return {
        text: "",
        toolCalls: first
          ? [
              {
                id: "launch",
                toolName: "Bash",
                args: {
                  command,
                  run_in_background: true,
                  background_behavior: behavior,
                  ...(options.isolated === false ? {} : { isolation: "worktree" }),
                },
              },
            ]
          : [],
        stopReason: first ? "tool_use" : "stop",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    }
  }
  registerProvider(provider, Scripted);
  const approvals: string[] = [];
  const engine = new Engine({
    modules: [createCodingModule()],
    llm: { provider, model: "synthetic", apiKey: "fixture" } as never,
    cwd: root,
    projectTrusted: true,
    permissionMode: "bypassPermissions",
    preset: "terminal-coding",
    settingsScope: "isolated",
    sandbox: defaultSandboxConfig(options.sandbox ?? "off"),
    approvalBackend: {
      async requestApproval(request, opts) {
        if (opts?.requireExplicitApproval) approvals.push(request.toolName);
        return { approved: options.approve !== false };
      },
    },
    ...(options.trusted
      ? {
          workspaceBridge: {
            switch: async () => {
              throw new Error("unexpected switch");
            },
            resolve: async () => ({ cwd: root, projectTrusted: options.trusted!() }),
          },
        }
      : {}),
  });
  const events: string[] = [];
  const prior = new Set(shells.listForSession(sessionId).map((s) => s.shellId));
  try {
    await engine.run("Run the requested background task", {
      sessionId,
      onStream(event) {
        if (event.type === "agent_end" && event.delivery) {
          child = { childSessionId: event.agentId, deliveryId: event.delivery.id };
        }
        if (event.type === "tool_result") events.push(JSON.stringify(event));
      },
    });
    const shell = shells.listForSession(sessionId).find((s) => !prior.has(s.shellId));
    return {
      shell,
      child,
      approvals,
      events,
      engine,
      async finish() {
        if (!shell) throw new Error("no launch: " + events.join("; "));
        for (let i = 0; i < 500; i++) {
          const value = shells.waitSnapshot(shell.shellId, sessionId);
          if (value && value.status !== "running") return value;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error("shell did not settle");
      },
    };
  } catch (error) {
    await engine.dispose();
    throw error;
  }
}

export async function hostDiff(sessionId: string, request: unknown, historical = false) {
  const { workspaceReads } = await import("../desktop-host/workspace-reads.js");
  const method = new Map(
    workspaceReads(
      async () => ({ sessions: [], nextCursor: null }),
      () => {},
    ),
  ).get("review/diff")!;
  return (await method.run(
    {
      identity: {
        webContentsId: 1,
        frameGeneration: 1,
        frameToken: "fixture",
        windowKind: "workbench",
      },
      documentSignal: new AbortController().signal,
      assertCurrent() {},
      historical,
    },
    { sessionId, request },
  )) as ReviewGitDiffResult;
}
