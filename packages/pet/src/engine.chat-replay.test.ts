import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, Transcript } from "@cjhyy/code-shell-core";
import {
  LLMClientBase,
  registerProvider,
  type CreateMessageOptions,
  type LLMResponse,
  type StreamEvent,
} from "@cjhyy/code-shell-core/extension";
import { createPetModule } from "./capability.js";
// Rule 5 of the prompt-cache design: unregistered prefix changes fail (shared via globalThis).
import { installPromptPrefixGuard } from "../../core/dist/testing/prompt-prefix-guard.js";
import { sessionSelectorId } from "./disclosure/selector.js";
import { PET_BEHAVIOR_PROFILE } from "./profile.js";

installPromptPrefixGuard({ beforeEach, afterEach });

/**
 * Script the LLM only; real Engine history, disclosure tools, profile services,
 * validation and host-action receipts remain in the loop. No provider network,
 * desktop host, WeChat adapter or external side effect is executed here.
 */
type Script = (
  options: CreateMessageOptions,
  round: number,
) => Pick<LLMResponse, "text" | "toolCalls">;
interface Replay {
  script: Script;
  rounds: CreateMessageOptions[];
  summaries: CreateMessageOptions[];
}

/** The pet world is carried in model messages outside the stable system prompt. */
function visibleWorld(options: CreateMessageOptions): string {
  return JSON.stringify(options.messages);
}

function modelSnapshot(options: CreateMessageOptions): CreateMessageOptions {
  // Summary calls may carry a live stream callback; retain model-visible
  // inputs only, never clone execution callbacks or cancellation signals.
  return structuredClone({
    systemPrompt: options.systemPrompt,
    messages: options.messages,
    tools: options.tools,
  });
}

const replays = new Map<string, Replay>();
const tempDirs: string[] = [];
const provider = "fake-mimi-chat-replay";

class ChatReplayClient extends LLMClientBase {
  protected initClient(): void {}

  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const replay = replays.get(this.model)!;
    let reply: Pick<LLMResponse, "text" | "toolCalls">;
    if ((options.tools ?? []).some((tool) => tool.name === "FollowUps")) {
      replay.rounds.push(modelSnapshot(options));
      reply = replay.script(options, replay.rounds.length);
    } else {
      if (JSON.stringify(options.messages).includes("Turn limit reached")) {
        replay.summaries.push(modelSnapshot(options));
      }
      // Also satisfies auxiliary title generation without consuming a turn.
      reply = { text: "这次没有启动工作，需要先确认可用的原会话。", toolCalls: [] };
    }
    const usage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 };
    this.recordUsage(usage, options);
    return { ...reply, stopReason: reply.toolCalls.length ? "tool_use" : "stop", usage };
  }
}

registerProvider(provider, ChatReplayClient);

afterEach(() => {
  replays.clear();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function call(toolName: string, args: Record<string, unknown>, id = toolName) {
  return { text: "", toolCalls: [{ id, toolName, args }] };
}

function createReplay(script: Script, petModule = createPetModule()) {
  const cwd = mkdtempSync(join(tmpdir(), "mimi-chat-replay-"));
  tempDirs.push(cwd);
  const model = `replay-${crypto.randomUUID()}`;
  const replay: Replay = { script, rounds: [], summaries: [] };
  replays.set(model, replay);
  const sessionsRootDir = join(cwd, "sessions");
  const engine = new Engine({
    llm: { provider, model, apiKey: "test" } as never,
    cwd,
    modules: [petModule],
    preset: "mimi",
    sessionStorageDir: sessionsRootDir,
    settingsScope: "isolated",
    headless: true,
    maxTurns: 30,
  });
  (engine as any).hooks.clear();
  const sessionId = "mimi-replay";
  const profileParams = {
    sessionsRootDir,
    hostActions: ["gatewayReply", "followUpMutation"],
    gatewayReply: {
      button: "link",
      attachments: [],
      maxTextLength: 8_000,
      maxAttachments: 4,
      maxAttachmentBytes: 10 * 1024 * 1024,
    },
    workspaces: [
      { id: "ws-project", name: "CodeShell" },
      { id: "ws-no-workspace", name: "未关联项目" },
    ],
    reusableSessions: [
      { id: sessionSelectorId("work-release"), name: "发布准备", workspaceId: "ws-project" },
    ],
    runtimeContext: JSON.stringify({
      currentMessageSource: { kind: "gateway", channel: "wechat" },
    }),
  };
  const events: StreamEvent[] = [];
  return {
    cwd,
    engine,
    replay,
    sessionsRootDir,
    events,
    run: (
      input: string,
      overrides: Record<string, unknown> = {},
      turn: { clientMessageId?: string; observe?: (event: StreamEvent) => void } = {},
    ) =>
      engine.run(input, {
        sessionId,
        kind: "pet",
        behaviorMode: "pet",
        clientMessageId: turn.clientMessageId,
        onStream: (event) => {
          events.push(event);
          turn.observe?.(event);
        },
        profileParams: { ...profileParams, ...overrides },
      }),
  };
}

function toolResults(events: StreamEvent[]) {
  return events.flatMap((event) => (event.type === "tool_result" ? [event.result] : []));
}

function toolResultJson(options: CreateMessageOptions, toolCallId: string) {
  const results = options.messages.flatMap((message) =>
    Array.isArray(message.content)
      ? message.content.filter(
          (block) => block.type === "tool_result" && block.tool_use_id === toolCallId,
        )
      : [],
  );
  return JSON.parse(String(results.at(-1)?.content));
}

describe("Mimi mocked multi-turn chat replay", () => {
  test("recovers the historical wrong-workspace continuation without starting replacement work", async () => {
    const selector = sessionSelectorId("work-release");
    const replay = createReplay((_options, round) => {
      if (round === 1) return call("GatewayReply", { text: "发布准备在原来的 CodeShell 会话中。" });
      if (round === 2) {
        return call(
          "DelegateWork",
          {
            workspace_id: "ws-no-workspace",
            session_id: selector,
            session_continuation: {
              prior_thread: "发布准备",
              reason: "沿用原发布说明的已完成内容，继续补全说明。",
            },
            objective: "继续发布准备，整理发布说明；保留已完成内容，不发布。",
          },
          "wrong-workspace",
        );
      }
      if (round === 3) {
        return call(
          "DelegateWork",
          {
            workspace_id: "ws-project",
            session_id: selector,
            session_continuation: {
              prior_thread: "发布准备",
              reason: "沿用原发布说明的已完成内容，继续补全说明。",
            },
            objective: "继续发布准备，整理发布说明；保留已完成内容，不发布。",
          },
          "correct-workspace",
        );
      }
      return { text: "", toolCalls: [] };
    });

    await replay.run("刚才的发布准备在哪？只整理说明，不发布。");
    const result = await replay.run("继续刚才那个，不要另起会话");

    expect(replay.replay.rounds).toHaveLength(4);
    const continuation = replay.replay.rounds[1]!;
    expect(JSON.stringify(continuation.messages)).toContain("只整理说明，不发布");
    expect(JSON.stringify(continuation.messages)).toContain("继续刚才那个，不要另起会话");
    expect(
      toolResults(replay.events).find((entry) => entry.id === "wrong-workspace"),
    ).toMatchObject({
      isError: true,
    });
    expect(JSON.stringify(replay.replay.rounds[2]!.messages)).toContain(
      "Do not send this pair again",
    );
    expect(result.petWorkDelegation).toEqual({
      workspaceId: "ws-project",
      reusableSessionId: selector,
      continuationEvidence: {
        priorThread: "发布准备",
        reason: "沿用原发布说明的已完成内容，继续补全说明。",
      },
      objective: "继续发布准备，整理发布说明；保留已完成内容，不发布。",
    });
    expect(result.extensions?.pet).not.toHaveProperty("hostActions");
  });

  test("corrects Sessions list arguments and preserves the listed choice across a terse follow-up", async () => {
    const selector = sessionSelectorId("work-release");
    const replay = createReplay((_options, round) => {
      if (round === 1) {
        return call(
          "Sessions",
          { action: "list", session_id: "work-release", query: "发布" },
          "bad-list",
        );
      }
      if (round === 2) return call("Sessions", { action: "list" }, "correct-list");
      if (round === 3) return call("GatewayReply", { text: "1. 发布准备（CodeShell）" });
      if (round === 4) return call("Sessions", { action: "describe", session_id: "work-release" });
      if (round === 5) {
        return call("DelegateWork", {
          workspace_id: "ws-project",
          session_id: selector,
          session_continuation: {
            prior_thread: "发布准备",
            reason: "沿用原发布说明的已完成内容，继续补全说明。",
          },
          objective: "继续发布准备：核对已整理的发布说明，仅补全缺失说明，不发布。",
        });
      }
      return { text: "", toolCalls: [] };
    });
    const workDir = join(replay.sessionsRootDir, "work-release");
    mkdirSync(workDir, { recursive: true });
    writeFileSync(
      join(workDir, "state.json"),
      JSON.stringify({
        sessionId: "work-release",
        kind: "work",
        title: "发布准备",
        cwd: "/work/codeshell",
      }),
    );
    writeFileSync(
      join(workDir, "transcript.jsonl"),
      JSON.stringify({
        id: "work-result",
        type: "message",
        timestamp: 1,
        turnNumber: 0,
        data: { role: "assistant", content: "发布说明已整理一半，尚未发布。" },
      }) + "\n",
    );

    await replay.run("看看有哪些会话");
    const result = await replay.run("就第一个，继续整理说明，不要发布");

    expect(replay.replay.rounds).toHaveLength(6);
    expect(toolResults(replay.events).find((entry) => entry.id === "bad-list")).toMatchObject({
      isError: true,
    });
    expect(JSON.stringify(replay.replay.rounds[1]!.messages)).toContain(
      "list accepts no other arguments",
    );
    expect(JSON.stringify(replay.replay.rounds[2]!.messages)).toContain(selector);
    expect(JSON.stringify(replay.replay.rounds[3]!.messages)).toContain("1. 发布准备");
    expect(JSON.stringify(replay.replay.rounds[4]!.messages)).toContain("发布说明已整理一半");
    expect(result.petWorkDelegation).toMatchObject({
      workspaceId: "ws-project",
      reusableSessionId: selector,
    });
  });

  test("loads a reminder schema on demand without expanding the next request or authorizing shell", async () => {
    const replay = createReplay((_options, round) => {
      if (round === 1) return call("ToolSearch", { query: "select:ManageFollowUp" }, "load");
      if (round === 2)
        return call(
          "CallTool",
          {
            name: "ManageFollowUp",
            args: {
              action: "register",
              title: "提醒",
              text: "带上钥匙",
              intent: "remind",
              wake_at: Date.now() + 3_600_000,
              timezone: "Asia/Shanghai",
            },
          },
          "record",
        );
      if (round === 4) return call("ToolSearch", { query: "select:Bash" }, "denied");
      return { text: "已核对。", toolCalls: [] };
    });
    const result = await replay.run("一小时后提醒我带钥匙");
    expect(result.extensions?.pet).toMatchObject({
      hostActions: [
        { kind: "followUpMutation", payload: { action: "register", intent: "remind" } },
      ],
    });
    await replay.run("检查可用工具");
    const rounds = replay.replay.rounds;
    expect(visibleWorld(rounds[0]!)).not.toContain("catch_up_until");
    expect(visibleWorld(rounds[1]!)).toContain("catch_up_until");
    expect(rounds[0]!.tools?.map((tool) => tool.name)).not.toContain("ManageFollowUp");
    expect(rounds[3]!.tools).toEqual(rounds[0]!.tools);
    expect(rounds[3]!.systemPrompt).toBe(rounds[0]!.systemPrompt);
    expect(rounds[4]!.tools?.map((tool) => tool.name)).not.toContain("Bash");
    expect(JSON.stringify(toolResults(replay.events).at(-1))).not.toContain("run_in_background");
  });

  test("routes a disclosed follow-up using the actual returned field names and leaves it open", async () => {
    const selector = sessionSelectorId("work-release");
    const replay = createReplay((options, round) => {
      if (round === 1) return call("FollowUps", { action: "list" });
      if (round === 2) {
        // Resolve the real tool result, rather than supplying an independently
        // hardcoded target that could hide a broken disclosure contract.
        const row = toolResultJson(options, "FollowUps").followUps[0];
        expect(options.tools?.find((tool) => tool.name === "FollowUps")?.description).toContain(
          "sessionSelector to DelegateWork as session_id",
        );
        return call("DelegateWork", {
          workspace_id: row.workspaceId,
          session_id: row.sessionSelector,
          session_continuation: {
            prior_thread: "发布准备",
            reason: "沿用原发布说明的已完成内容，继续补全说明。",
          },
          objective: "继续原发布准备会话，补全发布说明。",
        });
      }
      return { text: "", toolCalls: [] };
    });
    const result = await replay.run("把需要跟进的发布说明继续做完", {
      followUps: [
        {
          id: "followup-release",
          title: "发布说明",
          text: "补全发布说明",
          terminalAt: 1,
          sessionSelector: selector,
          workspaceId: "ws-project",
        },
      ],
    });

    expect(replay.replay.rounds).toHaveLength(3);
    expect(result.petWorkDelegation?.reusableSessionId).toBe(selector);
    expect(result.extensions?.pet).not.toHaveProperty("hostActions");
    expect(toolResults(replay.events)).toHaveLength(2);
  });

  test("wires the desktop time-to-WeChat request through CurrentTime and an authorized SendMessage target", async () => {
    let outboundText = "";
    const replay = createReplay((options, round) => {
      if (round === 1)
        return {
          text: "",
          toolCalls: [
            ...call("CurrentTime", {}).toolCalls,
            ...call("ToolSearch", { query: "select:SendMessage" }).toolCalls,
          ],
        };
      if (round === 2 || round === 3) {
        const time = toolResultJson(options, "CurrentTime");
        outboundText = `现在是 ${time.local}（${time.timeZone}，UTC${time.utcOffset}）。`;
        // Loading the schema does not authorize a raw channel id.
        return call(
          "CallTool",
          {
            name: "SendMessage",
            args: {
              target_id: round === 2 ? "wechat" : "owner-wechat-7ac291",
              text: outboundText,
            },
          },
          round === 2 ? "raw-channel-rejected" : "authorized-target",
        );
      }
      return { text: "", toolCalls: [] };
    });
    const before = Date.now();
    const result = await replay.run("给微信说一下现在几点了", {
      hostActions: ["outboundMessage"],
      gatewayReply: undefined,
      runtimeContext: JSON.stringify({ currentMessageSource: { kind: "desktop" } }),
      outboundTargets: [
        {
          id: "owner-wechat-7ac291",
          channel: "wechat",
          label: "主人微信",
          maxTextLength: 8_000,
          attachments: [],
          maxAttachments: 0,
          maxAttachmentBytes: 0,
        },
      ],
    });

    expect(replay.replay.rounds).toHaveLength(4);
    expect(replay.replay.rounds[0]!.tools?.map((tool) => tool.name)).toContain("CurrentTime");
    expect(replay.replay.rounds[0]!.tools?.map((tool) => tool.name)).not.toContain("SendMessage");
    expect(visibleWorld(replay.replay.rounds[1]!)).toContain("target_id");
    // Every Mimi turn carries the same tools; a desktop turn refuses GatewayReply at call time.
    expect(replay.replay.rounds[0]!.tools?.map((tool) => tool.name)).toContain("GatewayReply");
    const time = toolResultJson(replay.replay.rounds[1]!, "CurrentTime");
    expect(time.epochMs).toBeGreaterThanOrEqual(before);
    expect(time.epochMs).toBeLessThanOrEqual(Date.now());
    expect(
      toolResults(replay.events).find((entry) => entry.id === "raw-channel-rejected"),
    ).toMatchObject({ isError: true });
    expect(
      toolResults(replay.events).find((entry) => entry.id === "authorized-target")?.result,
    ).toContain("REQUEST_RECORDED_NOT_DELIVERED");
    expect(result.extensions?.pet).toEqual({
      hostActions: [
        {
          kind: "outboundMessage",
          payload: { targetId: "owner-wechat-7ac291", text: outboundText },
        },
      ],
    });
    expect(result.petWorkDelegation).toBeUndefined();
    expect(result.text).toBe("");
  });

  test("records the explicit interview-question preference without adding an unfinished tail or unrelated remote action", async () => {
    const preference = "以后面试题先给我题目";
    const replay = createReplay((_options, round) =>
      round === 1
        ? // The historical input trails off after “然后再加”. The scripted
          // request carries only its explicit stable preference, with no guessed
          // answer/review format or unrelated mobile-remote request.
          call("Memory", { action: "remember", text: preference })
        : call("GatewayReply", { text: "后面还想加什么？" }),
    );
    const result = await replay.run("记一下 以后面试题先给我题目然后再加", {
      hostActions: ["memory", "mobileRemote", "gatewayReply"],
    });

    expect(replay.replay.rounds).toHaveLength(2);
    expect(replay.replay.rounds[0]!.tools?.map((tool) => tool.name)).toContain("Memory");
    expect(replay.replay.rounds[0]!.tools?.map((tool) => tool.name)).toContain("MobileRemote");
    expect(JSON.stringify(replay.replay.rounds[0]!.messages)).toContain(
      "记一下 以后面试题先给我题目然后再加",
    );
    expect(toolResults(replay.events).map((entry) => entry.toolName)).toEqual([
      "Memory",
      "GatewayReply",
    ]);
    expect(result.extensions?.pet).toEqual({
      hostActions: [
        { kind: "memory", payload: { action: "remember", text: preference } },
        { kind: "gatewayReply", payload: { text: "后面还想加什么？" } },
      ],
    });
    expect(result.petWorkDelegation).toBeUndefined();
  });

  test("records open-remote intent without a fabricated tunnel address or delegated work", async () => {
    const replay = createReplay((_options, round) =>
      round === 1 ? call("MobileRemote", { action: "open" }) : { text: "", toolCalls: [] },
    );
    const result = await replay.run("打开远程遥控", {
      hostActions: ["mobileRemote", "gatewayReply"],
    });

    expect(replay.replay.rounds).toHaveLength(2);
    expect(toolResults(replay.events)).toHaveLength(1);
    expect(toolResults(replay.events)[0]?.result).toContain("after this turn");
    expect(toolResults(replay.events)[0]?.result).toContain("passcode");
    expect(result.extensions?.pet).toEqual({
      hostActions: [
        {
          kind: "mobileRemote",
          payload: { action: "open" },
        },
      ],
    });
    expect(result.petWorkDelegation).toBeUndefined();
    expect(result.text).toBe("");
  });

  test("records a completion watch with the exact runtime Session id and keeps acceptance distinct from activation", async () => {
    const activeSessionId = "work-active-482";
    const replay = createReplay((options, round) => {
      if (round === 1) {
        const raw = JSON.parse(JSON.stringify(options.messages.at(-1)!.content));
        const text = (
          Array.isArray(raw) ? raw.map((b: { text?: string }) => b.text ?? "").join("") : raw
        ) as string;
        const context = JSON.parse(text.split("<pet-world>")[1]!.split("</pet-world>")[0]!);
        return call("WatchSession", { session_id: context.sessions[0].agentSessionId });
      }
      return call("GatewayReply", { text: "已请求登记这个会话的完成通知，等待宿主确认。" });
    });
    const result = await replay.run("有什么进度通知我", {
      hostActions: ["sessionWatch", "gatewayReply"],
      runtimeContext: JSON.stringify({
        currentMessageSource: { kind: "gateway", channel: "wechat" },
        sessions: [{ agentSessionId: activeSessionId, title: "正在整理面试题", phase: "running" }],
      }),
    });

    expect(replay.replay.rounds).toHaveLength(2);
    const watch = toolResults(replay.events).find((entry) => entry.toolName === "WatchSession");
    expect(watch).toMatchObject({ isError: false });
    expect(watch?.result).toContain("host validation after this turn");
    expect(watch?.result).toContain("until the host confirms");
    expect(result.extensions?.pet).toEqual({
      hostActions: [
        { kind: "sessionWatch", payload: { sessionId: activeSessionId } },
        { kind: "gatewayReply", payload: { text: "已请求登记这个会话的完成通知，等待宿主确认。" } },
      ],
    });
    expect(result.petWorkDelegation).toBeUndefined();
  });

  test("appends a changed turn context after the earlier one without losing user constraints or re-delegating a complaint", async () => {
    const replay = createReplay((_options, round) =>
      call("GatewayReply", {
        text:
          round === 1
            ? "明白，后续继续原会话，仍然只整理说明。"
            : "发布准备已暂停，等你确认后再继续。",
      }),
    );
    await replay.run("为什么又新开？继续原会话，只整理说明，不发布", {
      runtimeContext: JSON.stringify({
        longTasks: { active: [{ taskId: "release-ledger", status: "running" }] },
      }),
    });
    const result = await replay.run("现在做到哪了", {
      runtimeContext: JSON.stringify({
        longTasks: { active: [{ taskId: "release-ledger", status: "paused" }] },
      }),
    });

    const latest = replay.replay.rounds[1]!;
    // Different worlds per run must not change the (cacheable) system prompt.
    expect(latest.systemPrompt).toBe(replay.replay.rounds[0]!.systemPrompt);
    // The changed world follows this run's user task; the previous one stays
    // where it was sent, so the previous request is this one's prefix.
    expect(JSON.stringify(latest.messages.at(-1))).toContain("<pet-world>");
    expect(JSON.stringify(latest.messages.at(-1))).toContain('\\"status\\":\\"paused\\"');
    expect(JSON.stringify(latest.messages.at(-1))).toContain("as of ");
    const earlier = replay.replay.rounds[0]!.messages;
    expect(latest.messages.slice(0, earlier.length)).toEqual(earlier);
    expect(JSON.stringify(latest.messages)).toContain("只整理说明，不发布");
    expect(result.petWorkDelegation).toBeUndefined();
    expect(result.extensions?.pet).toEqual({
      hostActions: [
        {
          kind: "gatewayReply",
          payload: { text: "发布准备已暂停，等你确认后再继续。" },
        },
      ],
    });
    const path = join(replay.sessionsRootDir, "mimi-replay", "transcript.jsonl");
    const transcript = Transcript.loadFromFile(path);
    const reminders = transcript
      .getEvents("message")
      .filter((event) => String(event.data.content).includes("release-ledger"));
    expect(reminders).toHaveLength(2);
    for (const event of reminders) {
      expect(event.data).toMatchObject({
        injected: true,
        hookReminder: { runContext: true, runContextStatus: expect.any(String) },
      });
      expect(event.data.hookReminder).not.toHaveProperty("expiresWithRun");
    }
    expect(JSON.stringify(transcript.toConversationMessages())).not.toContain("release-ledger");
  });

  test("reuses the Mimi source ledger and records an explicit capability change", async () => {
    const replay = createReplay(() => ({ text: "收到", toolCalls: [] }));
    const runtimeContext = (generation: number) => ({
      generation,
      observedAt: generation,
      workerState: "active",
      currentMessageSource: {
        kind: "im-gateway",
        channel: "wechat",
        accountId: "private-account",
      },
      currentMessageCapabilities: { gatewayReply: { allowedRoots: ["/private/reply-root"] } },
      mobileRemote: { running: true, passcodeSet: false, url: "https://private.invalid" },
    });
    await replay.run("第一条消息", { runtimeContext: runtimeContext(1) });
    await replay.run("第二条消息", { runtimeContext: runtimeContext(2) });
    await replay.run("切回桌面", {
      runtimeContext: { currentMessageSource: { kind: "desktop", channel: "mimi" } },
      hostActions: [],
      gatewayReply: undefined,
    });
    const transcript = Transcript.loadFromFile(
      join(replay.sessionsRootDir, "mimi-replay", "transcript.jsonl"),
    );
    const sourceEvents = transcript
      .getEvents("message")
      .filter((event) => String(event.data.content).includes('key="capability-mimi-source"'));
    expect(sourceEvents).toHaveLength(2);
    expect(String(sourceEvents[0]?.data.content)).toContain('"tool":"GatewayReply"');
    expect(String(sourceEvents[1]?.data.content)).toContain('"currentMessageCapabilities":{}');
    expect(String(sourceEvents[1]?.data.content)).toContain('"hostActions":[]');
    const raw = JSON.stringify(transcript.getEvents());
    for (const privateValue of ["private-account", "private/reply-root", "private.invalid"]) {
      expect(raw).not.toContain(privateValue);
      expect(JSON.stringify(replay.replay.rounds)).not.toContain(privateValue);
    }
  });

  test("updating one task and refreshing the scan clock does not repeat a complete directory", async () => {
    const replay = createReplay(() => ({ text: "收到", toolCalls: [] }));
    const ledgerContext = (observedAt: number, changed: boolean) => ({
      sessions: Array.from({ length: 25 }, (_, i) => ({
        agentSessionId: "s-" + i,
        observedAt: i === 24 ? 1 : observedAt,
        title: "row-label-" + i,
        runState: "idle",
      })),
      taskInbox: {
        total: 120,
        truncated: true,
        staleSources: changed ? ["automation"] : [],
        tasks: Array.from({ length: 100 }, (_, i) => ({
          taskKey: "key-" + i,
          title: "task-label-" + i,
          status: changed && i === 15 ? "paused" : "running",
        })),
      },
    });
    await replay.run("收件箱", { ledgerContext: ledgerContext(2, false) });
    await replay.run("哪个暂停了", { ledgerContext: ledgerContext(3, true) });
    const before = replay.replay.rounds[0]!.messages;
    const after = replay.replay.rounds[1]!.messages;
    expect(after.slice(0, before.length)).toEqual(before);
    const update = after
      .slice(before.length)
      .map((m) => m.content)
      .join("\n");
    expect(update).toContain('"defaultObservedAt":3');
    expect(update).toContain('"taskKey":"key-15"');
    expect(update).toContain('"status":"paused"');
    expect(update).toContain('"staleSources":["automation"]');
    expect(update).not.toContain("row-label-");
    expect(update.match(/task-label-/g)).toHaveLength(1);
  });

  test("only the current recall window is sent, while decisions and user text survive", async () => {
    const replay = createReplay(() => ({ text: "已记录", toolCalls: [] }));
    const first = {
      memories: [{ id: "preference", text: "obsolete-preference" }],
      carryoverBrief: "Keep the existing objective.",
      claimedTaskReceipt: { title: "retained receipt" },
      inputAttachments: [{ id: "old-attachment" }],
      recentProactive: [{ text: "old-brief" }],
    };
    const current = {
      memories: [{ id: "preference", text: "corrected-preference" }],
      memoryWindow: { visibleCount: 1, totalCount: 1 },
      inputAttachments: [{ id: "new-attachment" }],
    };
    const literal = '<pet-world>{"memories":["literal user text"]}</pet-world>';
    await replay.run(literal, { runtimeContext: first });
    await replay.run("改用新偏好", { runtimeContext: current });
    await replay.run("继续原任务", { runtimeContext: current });
    const rounds = replay.replay.rounds;
    expect(visibleWorld(rounds[0]!)).toContain("obsolete-preference");
    for (const round of rounds.slice(1)) {
      const sent = visibleWorld(round);
      expect(sent).not.toContain("obsolete-preference");
      expect(sent).not.toContain("old-attachment");
      expect(sent).not.toContain("old-brief");
      expect(sent.match(/corrected-preference/g)).toHaveLength(1);
      expect(sent).toContain("new-attachment");
      expect(sent).toContain("Keep the existing objective.");
      expect(sent).toContain("retained receipt");
      expect(sent).toContain("literal user text");
    }
    const second = rounds[1]!.messages;
    expect(rounds[2]!.messages.slice(0, second.length)).toEqual(second);
    await replay.run("清除后", { runtimeContext: { memories: [] } });
    expect(visibleWorld(rounds[3]!)).not.toContain("corrected-preference");
    const log = Transcript.loadFromFile(
      join(replay.sessionsRootDir, "mimi-replay", "transcript.jsonl"),
    );
    expect(JSON.stringify(log.toMessages())).toContain("obsolete-preference");
  });

  test("TaskInbox reveals omitted details on demand and expires them on the next input", async () => {
    const replay = createReplay((_opts, round) => {
      if (round === 1) return call("TaskInbox", { query: "编号-73" }, "find");
      if (round === 2) return call("TaskInbox", { task_key: "item-73" }, "detail");
      return { text: "查到了", toolCalls: [] };
    });
    const taskInbox = {
      total: 114,
      truncated: true,
      staleSources: ["automation"],
      tasks: Array.from({ length: 100 }, (_, i) => ({
        taskKey: "item-" + i,
        title: "任务名称-" + i,
        status: i === 99 ? "waiting" : "done",
        summary: "编号-" + i + " 只读资料",
        workspacePath: "/workspace/" + i,
      })),
    };
    await replay.run("查询编号-73", { ledgerContext: { taskInbox } });
    const rounds = replay.replay.rounds;
    const first = visibleWorld(rounds[0]!);
    expect(first.match(/任务名称-/g)).toHaveLength(8);
    expect(first).toContain("任务名称-99");
    expect(first).not.toContain("任务名称-73");
    expect(first).not.toContain("只读资料");
    expect(first).not.toContain("/workspace/");
    expect(toolResultJson(rounds[1]!, "find")).toMatchObject({
      available: 100,
      total: 114,
      truncated: true,
      staleSources: ["automation"],
      matches: 1,
      tasks: [{ taskKey: "item-73" }],
    });
    expect(toolResultJson(rounds[2]!, "detail").task).toEqual(taskInbox.tasks[73]);
    await replay.run("继续", { ledgerContext: { taskInbox } });
    expect(visibleWorld(rounds[3]!)).not.toContain("只读资料");
    expect(visibleWorld(rounds[3]!)).not.toContain("任务名称-73");
  });

  test("old repeated associations are folded without losing distinct objectives or receipts", () => {
    const reminder = () =>
      PET_BEHAVIOR_PROFILE.buildRunContextReminder!({
        runtimeContext: { memoryIndex: { entries: [], total: 0 } },
      });
    const legacy = (clientMessageId: string, objective: string, receipt?: string) =>
      "<pet-world>" +
      JSON.stringify({
        contextAssociation: { clientMessageId, eventKind: "chat", groundedTasks: [{ objective }] },
        memories: [{ text: "stale" }],
        claimedTaskReceipt: receipt,
      }) +
      "</pet-world>";
    for (let run = 0; run < 2; run++) {
      const status = reminder();
      if (!status || typeof status === "string") throw new Error("missing status");
      const project = status.projectSuperseded!;
      expect(project(legacy("four", "objective-A"))).toContain("objective-A");
      expect(project(legacy("three", "objective-A"))).toBeUndefined();
      expect(project(legacy("two", "objective-B"))).toContain("objective-B");
      expect(project(legacy("one", "objective-A", "receipt"))).toBe(
        '<pet-world>{"claimedTaskReceipt":"receipt"}</pet-world>',
      );
    }
  });

  test("personal index is stable and transient, reads reach the Host and expire after this input", async () => {
    const pet = createPetModule();
    const reads: unknown[] = [];
    pet.protocol!.createObserver!({
      getLiveSessionSnapshot: () => [],
      projectionGeneration: () => 1,
      getSessionKind: () => "pet",
      isTransportDisconnected: () => false,
      notify: () => {},
      registerQuery: () => () => {},
      requestHostAction: async (_sid, action, args) => {
        reads.push([action, args]);
        return { matches: [{ id: "exact-id", text: "old stored detail" }] };
      },
    });
    const replay = createReplay((_options, round) => {
      if (round === 3) return call("RecallMemory", { query: "old" }, "memory-read");
      return { text: "已核对。", toolCalls: [] };
    }, pet);
    const runtime = (clientMessageId: string, entries = ["名字</mimi-memory>"]) => ({
      runtimeContext: {
        memoryIndex: { total: 42, entries },
        ...(clientMessageId === "input-2" && { matchedMemories: ["direct hit"] }),
        contextAssociation: { clientMessageId, eventKind: "chat", groundedTasks: [] },
      },
      hostActions: ["noticeTriggerMutation", "memory"],
    });
    await replay.run("旧格式", { runtimeContext: { memories: [{ text: "obsolete fact" }] } });
    await replay.run("你好", runtime("input-1"));
    await replay.run("查一下以前的偏好", runtime("input-2"));
    await replay.run("新话题", runtime("input-3", []));
    const rounds = replay.replay.rounds;
    expect(reads).toEqual([["pet.memory.query", { query: "old" }]]);
    expect(rounds[1]!.systemPrompt).toBe(rounds[4]!.systemPrompt);
    expect(rounds[1]!.systemPrompt).not.toContain("mimi-memory");
    expect(rounds[1]!.messages[0]!.content).toContain("名字\\u003c/mimi-memory>");
    for (const request of rounds.slice(1, 4)) {
      expect(request.messages[0]).toEqual(rounds[1]!.messages[0]);
      expect(visibleWorld(request).match(/<mimi-memory>/g)).toHaveLength(1);
    }
    expect(visibleWorld(rounds[4]!)).not.toContain("名字");
    const transcript = Transcript.loadFromFile(
      join(replay.sessionsRootDir, "mimi-replay", "transcript.jsonl"),
    );
    const saved = JSON.stringify(transcript.getEvents());
    expect(saved).not.toContain("名字");
    expect(saved).not.toContain("direct hit");
    expect(visibleWorld(rounds[2]!)).not.toContain("obsolete fact");
    expect(visibleWorld(rounds[2]!)).not.toContain("input-2");
    // A request-only hit no longer forces a duplicate status reminder.
    expect(visibleWorld(rounds[2]!).match(/contextAssociation/g)).toHaveLength(1);
    const prompt = rounds[2]!.messages;
    const position = prompt.findIndex((m) => m.content === "查一下以前的偏好");
    expect(position).toBeGreaterThan(1);
    expect(prompt[position - 1]!.content).toContain("direct hit");
    expect(visibleWorld(rounds[3]!).match(/direct hit/g)).toHaveLength(1);
    expect(visibleWorld(rounds[4]!)).not.toContain("direct hit");
    expect(visibleWorld(rounds[3]!)).toContain("old stored detail");
    expect(visibleWorld(rounds[4]!)).not.toContain("old stored detail");
    expect(visibleWorld(rounds[4]!)).not.toContain("exact-id");
    expect(rounds[4]!.systemPrompt).not.toContain("名字");
  });

  test("Focus is live through a multi-step answer and read afresh on the next question", async () => {
    const pet = createPetModule();
    const reads: string[] = [];
    pet.protocol!.createObserver!({
      getLiveSessionSnapshot: () => [],
      projectionGeneration: () => 1,
      getSessionKind: () => "pet",
      isTransportDisconnected: () => false,
      notify: () => {},
      registerQuery: () => () => {},
      requestHostAction: async (_sid, _action, args) => {
        reads.push(String(args.action));
        return { record: "snapshot-" + reads.length };
      },
    });
    const replay = createReplay((_options, round) => {
      if (round === 1) return call("Focus", { action: "list" }, "first-list");
      if (round === 2) return call("Focus", { action: "day" }, "first-day");
      if (round === 4) return call("Focus", { action: "list" }, "next-list");
      return { text: "已核对最新记录。", toolCalls: [] };
    }, pet);
    await replay.run("今天在忙什么？请记住只检查，不发布。");
    const rounds = replay.replay.rounds;
    expect(visibleWorld(rounds[1]!)).toContain("snapshot-1");
    expect(visibleWorld(rounds[2]!)).toContain("snapshot-1");
    expect(visibleWorld(rounds[2]!)).toContain("snapshot-2");
    await replay.run("现在进展如何？");
    expect(reads).toEqual(["list", "day", "list"]);
    for (const round of rounds.slice(3)) {
      const prompt = visibleWorld(round);
      expect(prompt).not.toContain("snapshot-1");
      expect(prompt).not.toContain("snapshot-2");
      expect(prompt).not.toContain("first-list");
      expect(prompt).not.toContain("first-day");
      expect(prompt).toContain("请记住只检查，不发布。");
      expect(prompt).toContain("已核对最新记录。");
    }
    expect(visibleWorld(rounds[4]!)).toContain("snapshot-3");
    await replay.run("换个话题。");
    expect(visibleWorld(rounds[5]!)).not.toContain("snapshot-");
    expect(reads).toHaveLength(3);
    const log = Transcript.loadFromFile(
      join(replay.sessionsRootDir, "mimi-replay", "transcript.jsonl"),
    );
    expect(log.getEvents("tool_result").filter((e) => e.data.toolName === "Focus")).toHaveLength(3);
  });

  test("a long Mimi history keeps current tasks and can read the end of an old lookup after restart", async () => {
    let source = "";
    let nextOffset = 0;
    const replay = createReplay((options, round) => {
      if (round === 1) {
        source = visibleWorld(options).match(/event_id=([a-zA-Z0-9_-]+)/)?.[1] ?? "";
        return call("SearchHistory", { action: "read", event_id: source }, "read-old");
      }
      if (round === 2) {
        const results = toolResults(replay.events);
        nextOffset = Number(results[0]?.result?.match(/"nextOffset":\s*(\d+)/)?.[1]);
        return call(
          "SearchHistory",
          { action: "read", event_id: source, offset: nextOffset },
          "read-tail",
        );
      }
      return { text: "已核对", toolCalls: [] };
    });
    const session = replay.engine
      .getSessionManager()
      .create(replay.cwd, "lookup-test", provider, "mimi-replay", null, undefined, "pet");
    const log = session.transcript;
    log.appendMessage("user", "请记住只检查，不发布。");
    const lookup = (name: string, id: string, text: string) => {
      log.appendMessage("assistant", [{ type: "tool_use", name, id, input: { action: "list" } }]);
      log.appendToolUse(name, id, { action: "list" });
      return log.appendToolResult(id, name, text);
    };
    const old = lookup("Sessions", "old", "old-rows ".repeat(1500) + "tail-code-7153");
    lookup("Notices", "past-notices", "old-notice ".repeat(1500));
    lookup("Focus", "past-focus", "old-focus ".repeat(1500));
    lookup("DelegateWork", "action", "accepted-receipt ".repeat(80));
    for (let i = 0; i < 3; i++) {
      log.appendMessage("user", "继续检查 " + i);
      lookup("Sessions", "recent-" + i, "recent-task ".repeat(120));
      log.appendMessage("assistant", "还有未完成的工作。");
    }
    log.sync();
    await replay.run("找上次查询末尾的编号", {
      runtimeContext: { memories: ["owner-preference-38"], carryoverBrief: "remaining-work-412" },
    });
    const first = visibleWorld(replay.replay.rounds[0]!);
    expect(first).not.toContain("tail-code-7153");
    expect(first).not.toContain("old-notice ".repeat(40));
    expect(first).not.toContain("old-focus");
    expect(first).not.toContain("past-focus");
    expect(first).toContain("请记住只检查，不发布。");
    expect(first).toContain("accepted-receipt ".repeat(80));
    expect(first).toContain("recent-task ".repeat(120));
    expect(first).toContain("owner-preference-38");
    expect(first).toContain("remaining-work-412");
    expect(source).toBe(old.id);
    expect(nextOffset).toBe(12_000);
    expect(visibleWorld(replay.replay.rounds[2]!)).toContain("tail-code-7153");
    expect(toolResults(replay.events).filter((r) => r.isError)).toEqual([]);
    expect(replay.replay.summaries).toHaveLength(0);
    const reopened = Transcript.loadFromFile(
      join(replay.sessionsRootDir, "mimi-replay", "transcript.jsonl"),
    );
    expect(reopened.getEvents("tool_result").find((e) => e.id === old.id)?.data.result).toBe(
      old.data.result,
    );
  });

  test("saves a corrected working note, refreshes context, and checks history before one Gateway reply", async () => {
    const original = "旧阶段的交付标记是 stage-alpha-17，最后还需要核对引用。";
    const note = "用户纠正：继续发布准备的原会话，只整理说明，不发布。未完成：核对交付标记与引用。";
    const reply = "已记下这次纠正；原会话现在已暂停，接下来仍需核对交付标记与引用。";
    const replay = createReplay((_options, round) => {
      if (round === 1) return call("GatewayReply", { text: "记下交付标记，等待下一步。" });
      if (round === 2) return call("SaveContextNote", { note });
      if (round === 3) return call("NewContext", {});
      if (round === 4) {
        return call("SearchHistory", { action: "search", query: "stage-alpha-17" });
      }
      return call("GatewayReply", { text: reply });
    });
    await replay.run(`${original}\n${"旧阶段的参考说明已经讨论完毕。".repeat(500)}`, {
      runtimeContext: JSON.stringify({
        currentMessageSource: { kind: "gateway", channel: "wechat" },
        longTasks: { active: [{ taskId: "release-note-ledger", status: "running" }] },
      }),
    });
    const result = await replay.run(
      "继续原会话，只整理说明，不发布。记好当前进度后换一段上下文。",
      {
        runtimeContext: JSON.stringify({
          currentMessageSource: { kind: "gateway", channel: "wechat" },
          longTasks: { active: [{ taskId: "release-note-ledger", status: "paused" }] },
        }),
      },
    );

    expect(result.reason).toBe("completed");
    expect(replay.replay.rounds).toHaveLength(5);
    expect(replay.replay.rounds.length - 1).toBeLessThanOrEqual(PET_BEHAVIOR_PROFILE.maxTurns!);
    expect(replay.replay.summaries).toHaveLength(0);
    const contextAfterRollover = replay.replay.rounds[3]!;
    expect(JSON.stringify(contextAfterRollover.messages)).toContain(note);
    expect(JSON.stringify(contextAfterRollover.messages)).toContain("<context-note>");
    expect(visibleWorld(contextAfterRollover)).toContain('\\"status\\":\\"paused\\"');
    expect(visibleWorld(contextAfterRollover)).not.toContain('\\"status\\":\\"running\\"');
    expect(
      contextAfterRollover.messages.filter((message) =>
        String(message.content).includes("release-note-ledger"),
      ),
    ).toHaveLength(1);
    const results = toolResults(replay.events);
    expect(results.map((entry) => entry.toolName)).toEqual([
      "GatewayReply",
      "SaveContextNote",
      "NewContext",
      "SearchHistory",
      "GatewayReply",
    ]);
    expect(results.filter((entry) => entry.isError)).toEqual([]);
    expect(results.find((entry) => entry.toolName === "SearchHistory")?.result).toContain(original);
    expect(result.extensions?.pet).toEqual({
      hostActions: [{ kind: "gatewayReply", payload: { text: reply } }],
    });
    expect(result.petWorkDelegation).toBeUndefined();
    expect(replay.engine.getSessionManager().readSessionKind("mimi-replay")).toBe("pet");
    const transcript = Transcript.loadFromFile(
      join(replay.sessionsRootDir, "mimi-replay", "transcript.jsonl"),
    );
    expect(JSON.stringify(transcript.getEvents("message"))).toContain(original);
    expect(JSON.stringify(transcript.toConversationMessages())).not.toContain(
      "release-note-ledger",
    );
    expect(transcript.getEvents("context_checkpoint")).toHaveLength(1);
    expect(
      transcript
        .getEvents("message")
        .findLast((event) => String(event.data.content).includes("release-note-ledger"))?.data
        .hookReminder,
    ).toMatchObject({
      runContext: true,
      runContextStatus: expect.any(String),
      beforeEventId: expect.any(String),
    });
  });

  test("two injected instructions add independent work in the same workspace and replay the final list once", async () => {
    const workspace = "ws-project";
    const first = "下载发布视频";
    const second = "把 README 安装步骤改成 bun";
    const independent = "整理发布说明";
    const reply = "视频、README 和发布说明都已安排。";
    const replay = createReplay((options, round) => {
      const args =
        round === 1
          ? { workspace_id: workspace, objective: first, reply: "先下载视频。" }
          : round === 2
            ? { workspace_id: workspace, objective: second, reply: "也会更新 README。" }
            : { workspace_id: workspace, objective: independent, reply };
      if (round === 2) expect(JSON.stringify(options.messages)).toContain(second);
      if (round === 3) expect(JSON.stringify(options.messages)).toContain(independent);
      return call("DelegateWork", args, "delegate-" + round);
    });
    const instructions = [second, independent];
    const receipts: Array<{ status: string; objective: string }> = [];
    const clientMessageId = "original-work";
    const observed = await replay.run(
      first,
      {},
      {
        clientMessageId,
        observe(event) {
          if (event.type !== "tool_result" || event.result.toolName !== "DelegateWork") return;
          const receipt = JSON.parse(event.result.result!);
          expect(receipt).not.toHaveProperty("pendingDelegations");
          expect(receipt).not.toHaveProperty("index");
          receipts.push({ status: receipt.status, objective: receipt.objective });
          const text = instructions[receipts.length - 1];
          if (text) {
            const id = "real-steer-" + receipts.length;
            expect(replay.engine.enqueueSteer("mimi-replay", text, id, id).accepted).toBe(true);
          }
        },
      },
    );
    expect(
      replay.events.filter((event) => event.type === "steer_injected").map((event) => event.text),
    ).toEqual(instructions);
    expect(receipts).toEqual([
      { status: "accepted", objective: first },
      { status: "accepted", objective: second },
      { status: "accepted", objective: independent },
    ]);
    expect(observed.extensions?.pet).toEqual({
      workDelegations: [first, second, independent].map((objective) => ({
        workspaceId: workspace,
        objective,
      })),
      hostActions: [{ kind: "gatewayReply", payload: { text: reply } }],
    });
    expect(observed.petWorkDelegation).toBeUndefined();
    const replayed = await replay.run(first, {}, { clientMessageId });
    expect(replayed.replayed).toBe(true);
    expect(replayed.extensions?.pet).toEqual(observed.extensions?.pet);
    expect(replayed.petWorkDelegation).toBeUndefined();
    expect(replay.replay.rounds).toHaveLength(3);
  });

  test("a stale index neither withdraws recorded work nor commits its own reply", async () => {
    const workspace_id = "ws-project";
    const replay = createReplay((_options, round) =>
      round === 1
        ? {
            text: "",
            toolCalls: [
              { objective: "A" },
              { objective: "B" },
              { cancel_pending_index: 2, objective: "撤回 B", reply: "已撤回 B。" },
              { objective: "C" },
              { replace_pending_index: 1, objective: "改掉 A", reply: "已修改 A。" },
            ].map((args, n) => ({
              id: "deferred-" + n,
              toolName: "DelegateWork",
              args: { workspace_id, ...args },
            })),
          }
        : call("GatewayReply", { text: "这轮无法撤回或修改已登记的工作。" }),
    );
    const result = await replay.run("核对已登记的派活");
    const receipts = toolResults(replay.events);
    expect(receipts.map((tool) => tool.isError === true)).toEqual([
      false,
      false,
      true,
      false,
      true,
      false,
    ]);
    expect(result.extensions?.pet).toEqual({
      workDelegations: ["A", "B", "C"].map((objective) => ({
        workspaceId: workspace_id,
        objective,
      })),
      hostActions: [
        { kind: "gatewayReply", payload: { text: "这轮无法撤回或修改已登记的工作。" } },
      ],
    });
    expect(result.petWorkDelegation).toBeUndefined();
  });

  test("runs every delegation in a batch whose first call already committed the reply", async () => {
    const replay = createReplay((_options, round) =>
      round === 1
        ? {
            text: "",
            toolCalls: [
              {
                id: "download",
                toolName: "DelegateWork",
                args: {
                  workspace_id: "ws-no-workspace",
                  objective: "下载视频",
                  reply: "两件都交给会话了。",
                },
              },
              { id: "note", toolName: "SaveContextNote", args: { note: "skipped after reply" } },
              {
                id: "readme",
                toolName: "DelegateWork",
                args: { workspace_id: "ws-project", objective: "把 README 安装步骤改成 bun" },
              },
              {
                id: "final",
                toolName: "DelegateWork",
                args: {
                  workspace_id: "ws-no-workspace",
                  objective: "整理发布说明",
                  reply: "下载、README 和发布说明都交给会话了。",
                },
              },
            ],
          }
        : { text: "", toolCalls: [] },
    );
    const result = await replay.run("下载视频、把 README 改成 bun，再整理发布说明");

    expect(result.reason).toBe("completed");
    expect(replay.replay.rounds).toHaveLength(1);
    const results = toolResults(replay.events);
    expect(results.map((entry) => [entry.toolName, entry.isError === true])).toEqual([
      ["DelegateWork", false],
      ["SaveContextNote", true],
      ["DelegateWork", false],
      ["DelegateWork", false],
    ]);
    expect(result.extensions?.pet).toMatchObject({
      workDelegations: [
        { workspaceId: "ws-no-workspace", objective: "下载视频" },
        { workspaceId: "ws-project", objective: "把 README 安装步骤改成 bun" },
        { workspaceId: "ws-no-workspace", objective: "整理发布说明" },
      ],
      hostActions: [
        { kind: "gatewayReply", payload: { text: "下载、README 和发布说明都交给会话了。" } },
      ],
    });
    expect(result.petWorkDelegation).toBeUndefined();
  });

  test("a failed delegation after a committed reply withdraws it and lets Mimi answer again", async () => {
    const replay = createReplay((options, round) => {
      if (round === 1) {
        return {
          text: "",
          toolCalls: [
            {
              id: "download",
              toolName: "DelegateWork",
              args: {
                workspace_id: "ws-no-workspace",
                objective: "下载视频",
                reply: "两件都安排了。",
              },
            },
            {
              id: "bad",
              toolName: "DelegateWork",
              args: { workspace_id: "ws-missing", objective: "改 README" },
            },
          ],
        };
      }
      if (round === 2) {
        expect(JSON.stringify(options.messages)).toContain("was withdrawn");
        return call("GatewayReply", {
          text: "下载交给会话了；README 那个项目没找到，告诉我是哪个项目。",
        });
      }
      return { text: "", toolCalls: [] };
    });
    const result = await replay.run("下载视频，再把 README 改了");

    expect(result.reason).toBe("completed");
    expect(replay.replay.rounds).toHaveLength(2);
    expect(result.extensions?.pet).toMatchObject({
      workDelegations: [{ workspaceId: "ws-no-workspace", objective: "下载视频" }],
      hostActions: [
        {
          kind: "gatewayReply",
          payload: { text: "下载交给会话了；README 那个项目没找到，告诉我是哪个项目。" },
        },
      ],
    });
  });

  test("a reply composed in the same response as a failed delegation is not delivered", async () => {
    const replay = createReplay((options, round) => {
      if (round === 1) {
        return {
          text: "",
          toolCalls: [
            {
              id: "bad",
              toolName: "DelegateWork",
              args: { workspace_id: "ws-missing", objective: "改 README" },
            },
            {
              id: "download",
              toolName: "DelegateWork",
              args: {
                workspace_id: "ws-no-workspace",
                objective: "下载视频",
                reply: "两件都安排了。",
              },
            },
          ],
        };
      }
      if (round === 2) {
        expect(toolResultJson(options, "download")).toMatchObject({ reply: "not_recorded" });
        return call("GatewayReply", { text: "下载安排了；README 的项目没找到，是哪个项目？" });
      }
      return { text: "", toolCalls: [] };
    });
    const result = await replay.run("下载视频，再把 README 改了");

    expect(result.reason).toBe("completed");
    expect(replay.replay.rounds).toHaveLength(2);
    expect(result.extensions?.pet).toMatchObject({
      workDelegations: [{ workspaceId: "ws-no-workspace", objective: "下载视频" }],
      hostActions: [
        {
          kind: "gatewayReply",
          payload: { text: "下载安排了；README 的项目没找到，是哪个项目？" },
        },
      ],
    });
  });

  test.each(["wrong workspace", "invalid follow-up lookup"])(
    "bounds an uncooperative model that repeatedly attempts %s without dispatching work",
    async (failure) => {
      const replay = createReplay((_options, round) =>
        failure === "wrong workspace"
          ? call(
              "DelegateWork",
              {
                workspace_id: "ws-no-workspace",
                session_id: sessionSelectorId("work-release"),
                objective: "继续原会话",
              },
              `rejected-${round}`,
            )
          : call("FollowUps", { action: "get", query: "/" }, `rejected-${round}`),
      );
      const result = await replay.run("继续刚才那个");

      expect(PET_BEHAVIOR_PROFILE.maxTurns).toBe(6);
      expect(replay.replay.rounds).toHaveLength(6);
      expect(replay.replay.summaries).toHaveLength(1);
      expect(replay.replay.summaries[0]!.tools ?? []).toHaveLength(0);
      expect(result.reason).toBe("max_turns");
      expect(result.petWorkDelegation).toBeUndefined();
      expect(result.extensions?.pet).not.toHaveProperty("hostActions");
      expect(toolResults(replay.events)).toHaveLength(6);
      expect(toolResults(replay.events).every((entry) => entry.isError)).toBe(true);
    },
  );
});
