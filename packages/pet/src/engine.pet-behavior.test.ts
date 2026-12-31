import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LLMClientBase } from "@cjhyy/code-shell-core/extension";
import { registerProvider } from "@cjhyy/code-shell-core/extension";
import type { CreateMessageOptions } from "@cjhyy/code-shell-core/extension";
import type { LLMResponse, Message, StreamEvent } from "@cjhyy/code-shell-core/extension";
import type { ToolDefinition } from "@cjhyy/code-shell-core/extension";
import { Engine, Transcript } from "@cjhyy/code-shell-core";
import { createPetModule } from "./capability.js";
import { PET_ALLOWED_TOOL_NAMES, PET_DEFERRED_TOOL_NAMES } from "./profile.js";
// Rule 5 of the prompt-cache design: unregistered prefix changes fail (shared via globalThis).
import { installPromptPrefixGuard } from "../../core/dist/testing/prompt-prefix-guard.js";

installPromptPrefixGuard({ beforeEach, afterEach });

const provider = "fake-pet-behavior";
const declared = [
  ...[...PET_ALLOWED_TOOL_NAMES].filter((name) => !PET_DEFERRED_TOOL_NAMES.has(name)),
  "CallTool",
].sort();
const calls = new Map<
  string,
  Array<{
    tools: string[];
    toolDefinitions: ToolDefinition[];
    systemPrompt: string;
    messages: Message[];
  }>
>();
const tempDirs: string[] = [];

class PetBehaviorClient extends LLMClientBase {
  protected initClient(): void {}

  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const modelCalls = calls.get(this.model)!;
    modelCalls.push({
      tools: (options.tools ?? []).map((tool) => tool.name),
      toolDefinitions: structuredClone(options.tools ?? []),
      systemPrompt: options.systemPrompt,
      messages: structuredClone(options.messages),
    });
    if (this.model.startsWith("pet-resume-") && modelCalls.length === 1) {
      const response: LLMResponse = {
        text: "",
        toolCalls: [
          {
            id: "receipt-choice",
            toolName: "DecideTaskReceipt",
            args: { key: "task-1:2:completed", action: "report" },
          },
        ],
        stopReason: "tool_use",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
      this.recordUsage(response.usage!, options);
      return response;
    }
    const gatewayReplyRound = modelCalls.filter((call) =>
      call.tools.includes("GatewayReply"),
    ).length;
    if (this.model.startsWith("gateway-reply-steer-")) {
      const response: LLMResponse = !modelCalls.at(-1)!.tools.includes("GatewayReply")
        ? {
            text: "session title",
            toolCalls: [],
            stopReason: "stop",
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          }
        : gatewayReplyRound === 1
          ? {
              text: "",
              toolCalls: [
                {
                  id: "gateway-reply-before-steer",
                  toolName: "GatewayReply",
                  args: { text: "旧回复" },
                },
              ],
              stopReason: "tool_use",
              usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            }
          : {
              text: "",
              toolCalls: [
                {
                  id: "gateway-reply-after-steer",
                  toolName: "GatewayReply",
                  args: { text: "合并后的新回复" },
                },
              ],
              stopReason: "tool_use",
              usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            };
      this.recordUsage(response.usage!, options);
      return response;
    }
    const response: LLMResponse = this.model.startsWith("gateway-reply-batch-")
      ? {
          text: "",
          toolCalls: [
            {
              id: "gateway-reply",
              toolName: "GatewayReply",
              args: { text: "工具回复" },
            },
            {
              id: "duplicate-gateway-reply",
              toolName: "GatewayReply",
              args: { text: "重复回复" },
            },
          ],
          stopReason: "tool_use",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        }
      : this.model.startsWith("gateway-reply-runaway-")
        ? !modelCalls.at(-1)!.tools.includes("GatewayReply")
          ? {
              text: "session title",
              toolCalls: [],
              stopReason: "stop",
              usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            }
          : gatewayReplyRound === 1
            ? {
                text: "",
                toolCalls: [
                  {
                    id: "gateway-reply",
                    toolName: "GatewayReply",
                    args: {
                      text: "工具回复",
                      button: { text: "打开", url: "https://example.test/result" },
                    },
                  },
                ],
                stopReason: "tool_use",
                usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
              }
            : gatewayReplyRound === 2
              ? {
                  text: "stray assistant text after the accepted reply",
                  toolCalls: [
                    {
                      id: "duplicate-gateway-reply",
                      toolName: "GatewayReply",
                      args: { text: "duplicate reply" },
                    },
                  ],
                  stopReason: "tool_use",
                  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
                }
              : {
                  text: "more stray assistant text",
                  toolCalls: [],
                  stopReason: "stop",
                  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
                }
        : modelCalls.length === 1 && this.model.startsWith("gateway-reply-")
          ? {
              text: "",
              toolCalls: [
                {
                  id: "gateway-reply",
                  toolName: "GatewayReply",
                  args: {
                    text: "工具回复",
                    button: { text: "打开", url: "https://example.test/result" },
                  },
                },
              ],
              stopReason: "tool_use",
              usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            }
          : modelCalls.length === 1
            ? {
                text: "",
                toolCalls: [
                  {
                    id: "forbidden-write",
                    toolName: "Write",
                    args: { file_path: "should-not-exist.txt", content: "blocked" },
                  },
                  {
                    id: "delegate-work",
                    toolName: "DelegateWork",
                    args: {
                      workspace_id: "workspace-codeshell",
                      session_id: "session-existing",
                      objective: "inspect CodeShell",
                    },
                  },
                ],
                stopReason: "tool_use",
                usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
              }
            : {
                text: "safe answer",
                toolCalls: [],
                stopReason: "stop",
                usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
              };
    this.recordUsage(response.usage!, options);
    return response;
  }
}

registerProvider(provider, PetBehaviorClient);

afterEach(() => {
  calls.clear();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Engine pet behavior", () => {
  test("persists manager identity and exposes only structured work delegation", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "engine-pet-"));
    tempDirs.push(cwd);
    // Pet's tool allowlist has no Skill tool, so installed skills must never
    // ride the dynamic-context message of a Mimi turn.
    const skillDir = join(cwd, ".code-shell", "skills", "pet-invisible-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: pet-invisible-skill\ndescription: must not appear in pet context\n---\nbody",
    );
    const model = `pet-${Date.now()}-${Math.random()}`;
    calls.set(model, []);
    const engine = new Engine({
      llm: { provider, model, apiKey: "test" } as never,
      cwd,
      modules: [createPetModule()],
      preset: "mimi",
      sessionStorageDir: join(cwd, "sessions"),
      permissionMode: "bypassPermissions",
      settingsScope: "isolated",
      headless: true,
      maxTurns: 3,
    });
    (engine as any).hooks.clear();

    const result = await engine.run("global status", {
      sessionId: "local-pet",
      kind: "pet",
      behaviorMode: "pet",
      permissionMode: "bypassPermissions",
      petRuntimeContext: '{"pending":[{"title":"runtime-only-hunter2"}]}',
      petWorkspaces: [
        { id: "workspace-codeshell", name: "CodeShell", description: "/work/codeshell" },
      ],
      profileParams: {
        reusableSessions: [
          {
            id: "session-existing",
            workspaceId: "workspace-codeshell",
            name: "Existing work",
          },
        ],
        sessionsRootDir: join(cwd, "sessions"),
      },
    });

    const first = calls.get(model)![0]!;
    expect(first.systemPrompt).toContain("# Local Mimi Manager Boundary");
    expect(first.systemPrompt).not.toContain("Bash background launch");
    expect(first.systemPrompt).toContain("ToolSearch");
    expect(first.tools).toContain("DelegateWork");
    expect(first.tools).toContain("RecallMemory");
    expect(first.tools).toContain("GatewayReply");
    expect(first.tools).toContain("CallTool");
    for (const name of PET_DEFERRED_TOOL_NAMES) {
      expect(first.systemPrompt).toContain(name);
      expect(first.tools).not.toContain(name);
    }
    expect(first.systemPrompt.length).toBeLessThan(21_000);
    expect(JSON.stringify(first.toolDefinitions).length).toBeLessThan(26_000);
    expect(first.systemPrompt).toContain("owner-authored personalization");
    expect(first.systemPrompt).toContain("never override Mimi's manager boundary");
    expect(first.systemPrompt).not.toContain("<!--PET:AUTO_DELEGATE-->");
    expect(first.systemPrompt).toContain("decide automatically");
    expect(first.systemPrompt).toContain("complaints, or corrections about Mimi's own routing");
    expect(first.systemPrompt).not.toContain("runtime-only-hunter2");
    // Volatile context message sits at the tail; a turn-limit reminder may follow it.
    const worldIndex = first.messages.findIndex((m) =>
      JSON.stringify(m).includes("runtime-only-hunter2"),
    );
    expect(worldIndex).toBeGreaterThanOrEqual(first.messages.length - 2);
    expect(JSON.stringify(first.messages.slice(0, worldIndex))).not.toContain(
      "runtime-only-hunter2",
    );
    expect(JSON.stringify(first.messages)).not.toContain("Goal 工具状态");
    expect(JSON.stringify(first.messages)).not.toContain("pet-invisible-skill");
    expect(JSON.stringify(first.messages)).not.toContain("active goal");
    // The initial declarations stay stable. The Host checks eligibility at call time.
    expect([...first.tools].sort()).toEqual(declared);
    expect(result.petWorkDelegation).toBeUndefined();
    expect(result.extensions?.pet).not.toHaveProperty("workDelegation");
    expect(existsSync(join(cwd, "should-not-exist.txt"))).toBe(false);
    expect(JSON.stringify(calls.get(model)![1]!.messages)).toContain(
      "not allowed by this run profile",
    );
    expect(JSON.stringify(calls.get(model)![1]!.messages)).toContain(
      "session_continuation is required",
    );
    expect(engine.getSessionManager().readSessionKind("local-pet")).toBe("pet");
    const transcript = Transcript.loadFromFile(
      join(cwd, "sessions", "local-pet", "transcript.jsonl"),
    );
    const reminders = transcript
      .getEvents("message")
      .filter((event) => String(event.data.content).includes("runtime-only-hunter2"));
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.data).toMatchObject({
      injected: true,
      hookReminder: { runContext: true, runContextStatus: expect.any(String) },
    });
    expect(JSON.stringify(transcript.toConversationMessages())).not.toContain(
      "runtime-only-hunter2",
    );
  });

  test("desktop keeps a compact prompt and direct access to each frequent tool", async () => {
    // The worker declares a different DelegateWork schema from the external manager.
    // Set worker flags only for synchronous module creation.
    const flags = {
      CODESHELL_AGENT_STDIO: process.env.CODESHELL_AGENT_STDIO,
      CODE_SHELL_WORKSPACE_ACCESS: process.env.CODE_SHELL_WORKSPACE_ACCESS,
    };
    let desktop: ReturnType<typeof createPetModule>;
    try {
      process.env.CODESHELL_AGENT_STDIO = "1";
      process.env.CODE_SHELL_WORKSPACE_ACCESS = "host";
      desktop = createPetModule();
    } finally {
      for (const [key, value] of Object.entries(flags)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    const cwd = mkdtempSync(join(tmpdir(), "mimi-native-prompt-"));
    tempDirs.push(cwd);
    const model = `pet-native-${crypto.randomUUID()}`;
    calls.set(model, []);
    const engine = new Engine({
      llm: { provider, model, apiKey: "test" } as never,
      cwd,
      modules: [desktop],
      preset: "mimi",
      sessionStorageDir: join(cwd, "sessions"),
      settingsScope: "isolated",
      headless: true,
      maxTurns: 3,
    });
    (engine as any).hooks.clear();
    await engine.run("status", { sessionId: "mimi", kind: "pet" });
    const first = calls.get(model)![0]!;
    // Character limits catch growth offline. Provider token accounting is separate.
    expect(first.systemPrompt.length).toBeLessThan(15_500);
    expect(JSON.stringify(first.toolDefinitions).length).toBeLessThan(16_000);
    expect([...first.tools].sort()).toEqual(declared);
    for (const name of [
      "Memory",
      "RecallMemory",
      "SaveContextNote",
      "NewContext",
      "SearchHistory",
      "DelegateWork",
      "Sessions",
      "TaskInbox",
      "Focus",
      "CurrentTime",
      "FollowUps",
      "MobileRemote",
      "ControlLongTask",
      "WatchSession",
      "DecideTaskReceipt",
      "Gateway",
      "GatewayReply",
      "ToolSearch",
      "CallTool",
    ])
      expect(first.tools).toContain(name);
    const delegate = first.toolDefinitions.find((t) => t.name === "DelegateWork")!;
    expect(delegate.inputSchema.properties).toHaveProperty("profile");
    expect(delegate.inputSchema.required).toEqual(["workspace_id", "objective"]);
    expect(first.systemPrompt).toContain("Verify the live store for current values or deletions");
    expect(first.systemPrompt).toContain("Save successfully before NewContext");
    expect(first.systemPrompt).toContain("Never save or reveal passwords");
  });

  test("restored pet identity keeps the safe profile and rejects kind rewrites", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "engine-pet-resume-"));
    tempDirs.push(cwd);
    const model = `pet-resume-${Date.now()}-${Math.random()}`;
    calls.set(model, []);
    const engine = new Engine({
      llm: { provider, model, apiKey: "test" } as never,
      cwd,
      modules: [createPetModule()],
      preset: "mimi",
      sessionStorageDir: join(cwd, "sessions"),
      permissionMode: "bypassPermissions",
      settingsScope: "isolated",
      headless: true,
      maxTurns: 3,
    });
    (engine as any).hooks.clear();
    const withReceipt = await engine.run("first", {
      sessionId: "pet",
      kind: "pet",
      profileParams: { closureReceiptKey: "task-1:2:completed" },
    });
    expect(withReceipt.extensions?.pet?.closureChoice).toEqual({
      key: "task-1:2:completed",
      action: "report",
    });
    const firstTools = calls.get(model)![0]!.tools;

    calls.set(model, []);
    const restored = await engine.run("second", { sessionId: "pet" });
    expect(calls.get(model)![0]!.tools).toEqual(firstTools);
    expect(restored.extensions?.pet).not.toHaveProperty("closureChoice");
    expect(JSON.stringify(calls.get(model)![1]!.messages)).toContain("does not own that receipt");
    expect(calls.get(model)![0]!.tools).not.toContain("Write");
    // Sessions stays in Mimi's tool table; without a host sessions root on this
    // turn its handler refuses the call.
    expect(calls.get(model)![0]!.tools).toContain("Sessions");

    await expect(engine.run("rewrite", { sessionId: "pet", kind: "work" })).rejects.toThrow(
      "session kind mismatch",
    );
  });

  test("an Engine opened without a preset still runs Mimi with her own tools and prompt", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "engine-pet-preset-"));
    tempDirs.push(cwd);
    const open = (preset?: string) => {
      const model = `pet-preset-${crypto.randomUUID()}`;
      calls.set(model, []);
      const engine = new Engine({
        llm: { provider, model, apiKey: "test" } as never,
        cwd,
        modules: [createPetModule()],
        ...(preset && { preset }),
        sessionStorageDir: join(cwd, "sessions"),
        permissionMode: "bypassPermissions",
        settingsScope: "isolated",
        headless: true,
        maxTurns: 3,
      });
      (engine as any).hooks.clear();
      return { engine, model };
    };
    const own = open("mimi");
    await own.engine.run("first", { sessionId: "pet", kind: "pet" });
    const expected = calls.get(own.model)![0]!;

    // Startup maintenance opens the saved Session knowing only its folder, and
    // the next chat turn reuses that Engine.
    const reopened = open();
    await reopened.engine.appendArchiveMarker("pet", {
      summary: "earlier turns",
      toClientMessageId: "missing",
      segmentId: "context-migration-v1",
    });
    await reopened.engine.run("second", { sessionId: "pet", kind: "pet", behaviorMode: "pet" });

    const actual = calls.get(reopened.model)![0]!;
    expect(actual.tools).toEqual(expected.tools);
    expect(actual.systemPrompt.replace(reopened.model, own.model)).toBe(expected.systemPrompt);
    // The table can come from the saved cache prefix; the executor's own
    // eligibility decides whether a call goes through.
    const state = reopened.engine.getSessionManager().readSessionState("pet");
    expect(state?.runPermissionProfile?.eligibleTools).toEqual([...PET_ALLOWED_TOOL_NAMES].sort());
  });

  test("a reloaded default preset does not replace Mimi's own", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "engine-pet-reload-"));
    tempDirs.push(cwd);
    const model = `pet-reload-${crypto.randomUUID()}`;
    calls.set(model, []);
    const engine = new Engine({
      llm: { provider, model, apiKey: "test" } as never,
      cwd,
      modules: [createPetModule()],
      preset: "mimi",
      sessionStorageDir: join(cwd, "sessions"),
      permissionMode: "bypassPermissions",
      settingsScope: "isolated",
      headless: true,
      maxTurns: 3,
    });
    (engine as any).hooks.clear();
    engine.refreshRuntimeConfig({ preset: "general" }, 1);

    await engine.run("status", { sessionId: "pet", kind: "pet" });

    expect([...calls.get(model)![0]!.tools].sort()).toEqual(declared);
  });

  test("explicit summary settings override Mimi's notes default without widening its tools", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "engine-pet-summary-"));
    tempDirs.push(cwd);
    mkdirSync(join(cwd, ".code-shell"));
    writeFileSync(
      join(cwd, ".code-shell", "settings.json"),
      JSON.stringify({ context: { strategy: "summary" } }),
    );
    const model = `pet-summary-${crypto.randomUUID()}`;
    calls.set(model, []);
    const engine = new Engine({
      llm: { provider, model, apiKey: "test" } as never,
      cwd,
      modules: [createPetModule()],
      preset: "mimi",
      sessionStorageDir: join(cwd, "sessions"),
      settingsScope: "project",
      headless: true,
      maxTurns: 3,
    });
    (engine as any).hooks.clear();

    await engine.run("global status", { sessionId: "pet-summary", kind: "pet" });

    const first = calls.get(model)![0]!;
    expect([...first.tools].sort()).toEqual(
      declared
        .filter((name) => !["SaveContextNote", "NewContext", "SearchHistory"].includes(name))
        .sort(),
    );
    expect(first.tools).not.toContain("SaveContextNote");
    expect(first.tools).not.toContain("NewContext");
    expect(first.tools).not.toContain("SearchHistory");
    expect(existsSync(join(cwd, "should-not-exist.txt"))).toBe(false);
    expect(engine.getSessionManager().readSessionKind("pet-summary")).toBe("pet");
  });

  test("exposes Gateway discovery before the per-route GatewayReply execution tool", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "engine-pet-gateway-reply-"));
    tempDirs.push(cwd);
    const model = `gateway-reply-${Date.now()}-${Math.random()}`;
    calls.set(model, []);
    const engine = new Engine({
      llm: { provider, model, apiKey: "test" } as never,
      cwd,
      modules: [createPetModule()],
      preset: "mimi",
      sessionStorageDir: join(cwd, "sessions"),
      permissionMode: "bypassPermissions",
      settingsScope: "isolated",
      headless: true,
      maxTurns: 3,
    });
    (engine as any).hooks.clear();
    const events: StreamEvent[] = [];

    const result = await engine.run("请通过 Gateway 回复", {
      sessionId: "gateway-pet",
      kind: "pet",
      behaviorMode: "pet",
      profileParams: {
        gateway: {
          currentChannel: "line",
          channels: [
            {
              channel: "line",
              capabilities: {
                inbound: {
                  text: true,
                  attachments: ["image", "file", "audio", "video"],
                },
                outbound: {
                  text: true,
                  maxTextLength: 8_000,
                  button: "native",
                  attachments: [],
                },
              },
            },
          ],
        },
        hostActions: ["gatewayReply"],
        gatewayReply: {
          button: "link",
          attachments: [],
          maxTextLength: 8_000,
          maxAttachments: 4,
          maxAttachmentBytes: 10 * 1024 * 1024,
        },
        sessionsRootDir: join(cwd, "sessions"),
      },
      onStream: (event) => events.push(event),
    });

    const first = calls.get(model)![0]!;
    expect([...first.tools].sort()).toEqual(declared);
    expect(
      first.toolDefinitions.find((tool) => tool.name === "Gateway")?.inputSchema.properties.action,
    ).toMatchObject({
      enum: ["search", "describe"],
    });
    expect(
      first.toolDefinitions.find((tool) => tool.name === "GatewayReply")?.inputSchema.properties,
    ).toHaveProperty("attachment_paths"); // static; the route's limits are refused at call time
    expect(events.filter((event) => event.type === "stream_request_start")).toHaveLength(1);
    expect(result.reason).toBe("completed");
    expect(result.extensions?.pet).toEqual({
      hostActions: [
        {
          kind: "gatewayReply",
          payload: {
            text: "工具回复",
            button: { text: "打开", url: "https://example.test/result" },
          },
        },
      ],
    });
  });

  test("stops after the first accepted GatewayReply even when the model would continue", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "engine-pet-gateway-reply-stop-"));
    tempDirs.push(cwd);
    const model = `gateway-reply-runaway-${Date.now()}-${Math.random()}`;
    calls.set(model, []);
    const events: StreamEvent[] = [];
    const engine = new Engine({
      llm: { provider, model, apiKey: "test" } as never,
      cwd,
      modules: [createPetModule()],
      preset: "mimi",
      sessionStorageDir: join(cwd, "sessions"),
      permissionMode: "bypassPermissions",
      settingsScope: "isolated",
      headless: true,
      maxTurns: 4,
    });
    (engine as any).hooks.clear();

    const result = await engine.run("请通过 Gateway 回复", {
      sessionId: "gateway-pet-runaway",
      kind: "pet",
      behaviorMode: "pet",
      onStream: (event) => events.push(event),
      profileParams: {
        hostActions: ["gatewayReply"],
        gatewayReply: {
          button: "link",
          attachments: [],
          maxTextLength: 8_000,
          maxAttachments: 4,
          maxAttachmentBytes: 10 * 1024 * 1024,
        },
        sessionsRootDir: join(cwd, "sessions"),
      },
    });

    expect(events.filter((event) => event.type === "stream_request_start")).toHaveLength(1);
    expect(calls.get(model)!.filter((call) => call.tools.includes("GatewayReply"))).toHaveLength(1);
    expect(result.reason).toBe("completed");
    expect(result.text).toBe("");
    expect(result.extensions?.pet).toEqual({
      hostActions: [
        {
          kind: "gatewayReply",
          payload: {
            text: "工具回复",
            button: { text: "打开", url: "https://example.test/result" },
          },
        },
      ],
    });
    expect(events.find((event) => event.type === "turn_complete")).toEqual({
      type: "turn_complete",
      reason: "completed",
      text: result.text,
      usage: result.usage,
      // GatewayReply is not declared as bookkeeping, as before this field existed.
      outcome: { didWork: true, backgroundPending: false },
      timestamp: expect.any(Number),
      startedAt: expect.any(Number),
      completedAt: expect.any(Number),
      durationMs: expect.any(Number),
      outputCursor: expect.any(String),
    });
  });

  test("replaces a pending GatewayReply when a steer joins the same turn", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "engine-pet-gateway-reply-steer-"));
    tempDirs.push(cwd);
    const model = `gateway-reply-steer-${Date.now()}-${Math.random()}`;
    calls.set(model, []);
    const events: StreamEvent[] = [];
    const engine = new Engine({
      llm: { provider, model, apiKey: "test" } as never,
      cwd,
      modules: [createPetModule()],
      preset: "mimi",
      sessionStorageDir: join(cwd, "sessions"),
      permissionMode: "bypassPermissions",
      settingsScope: "isolated",
      headless: true,
      maxTurns: 4,
    });
    (engine as any).hooks.clear();
    let steered = false;

    const result = await engine.run("先回复这条", {
      sessionId: "gateway-pet-steer",
      kind: "pet",
      behaviorMode: "pet",
      onStream: (event) => {
        events.push(event);
        if (
          !steered &&
          event.type === "tool_use_start" &&
          event.toolCall.id === "gateway-reply-before-steer"
        ) {
          steered = true;
          expect(
            engine.enqueueSteer(
              "gateway-pet-steer",
              "补充要求",
              "gateway-steer-1",
              "gateway-client-2",
            ).accepted,
          ).toBe(true);
        }
      },
      profileParams: {
        hostActions: ["gatewayReply"],
        gatewayReply: {
          button: "link",
          attachments: [],
          maxTextLength: 8_000,
          maxAttachments: 4,
          maxAttachmentBytes: 10 * 1024 * 1024,
        },
        sessionsRootDir: join(cwd, "sessions"),
      },
    });

    expect(events).toContainEqual({
      type: "steer_injected",
      text: "补充要求",
      id: "gateway-steer-1",
      sessionId: "gateway-pet-steer",
      clientMessageId: "gateway-client-2",
      timestamp: expect.any(Number),
      outputCursor: expect.any(String),
    });
    expect(calls.get(model)!.filter((call) => call.tools.includes("GatewayReply"))).toHaveLength(2);
    expect(result.extensions?.pet).toEqual({
      hostActions: [{ kind: "gatewayReply", payload: { text: "合并后的新回复" } }],
    });
  });

  test("skips duplicate GatewayReply calls left in the same model batch", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "engine-pet-gateway-reply-batch-"));
    tempDirs.push(cwd);
    const model = `gateway-reply-batch-${Date.now()}-${Math.random()}`;
    calls.set(model, []);
    const events: StreamEvent[] = [];
    const engine = new Engine({
      llm: { provider, model, apiKey: "test" } as never,
      cwd,
      modules: [createPetModule()],
      preset: "mimi",
      sessionStorageDir: join(cwd, "sessions"),
      permissionMode: "bypassPermissions",
      settingsScope: "isolated",
      headless: true,
      maxTurns: 4,
    });
    (engine as any).hooks.clear();

    const result = await engine.run("请通过 Gateway 回复", {
      sessionId: "gateway-pet-batch",
      kind: "pet",
      behaviorMode: "pet",
      onStream: (event) => events.push(event),
      profileParams: {
        hostActions: ["gatewayReply"],
        gatewayReply: {
          button: "link",
          attachments: [],
          maxTextLength: 8_000,
          maxAttachments: 4,
          maxAttachmentBytes: 10 * 1024 * 1024,
        },
        sessionsRootDir: join(cwd, "sessions"),
      },
    });

    const toolResults = events
      .filter(
        (event): event is Extract<StreamEvent, { type: "tool_result" }> =>
          event.type === "tool_result",
      )
      .map((event) => event.result);
    expect(events.filter((event) => event.type === "stream_request_start")).toHaveLength(1);
    expect(result.reason).toBe("completed");
    expect(result.extensions?.pet).toEqual({
      hostActions: [{ kind: "gatewayReply", payload: { text: "工具回复" } }],
    });
    expect(toolResults).toHaveLength(2);
    expect(toolResults[0]).toMatchObject({ id: "gateway-reply", isError: false });
    expect(toolResults[1]).toMatchObject({
      id: "duplicate-gateway-reply",
      isError: true,
      error: expect.stringContaining("authoritative host reply was already committed"),
    });
  });
});
