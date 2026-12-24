import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentClient,
  AgentServer,
  ChatSessionManager,
  Engine,
  compileComposition,
  type StreamEvent,
  createInProcessTransport,
  type RunParams,
} from "@cjhyy/code-shell-core";
import {
  LLMClientBase,
  registerProvider,
  type CreateMessageOptions,
  type LLMResponse,
} from "@cjhyy/code-shell-core/extension";
import { createPetLongTask, createPetModule, type PetLongTask } from "@cjhyy/code-shell-pet";
import { PET_IMMEDIATE_DELEGATION } from "@cjhyy/code-shell-pet/protocol";
import { ChatGateway } from "../packages/chat/src/chat-gateway.js";
import { createMimiPetChat } from "../packages/chat/src/gateway.js";
import { BUILTIN_CHANNEL_CAPABILITIES, type ChannelAdapter } from "../packages/chat/src/channel.js";
import { workspaceIdForPath } from "../packages/desktop/src/main/pet/pet-dispatch-helpers.js";
import {
  petDelegationClientMessageId,
  petDelegationSessionId,
  petDelegationTaskId,
} from "../packages/desktop/src/main/pet/pet-work-delegation-host.js";
import { PetDispatchService } from "../packages/desktop/src/main/pet/pet-dispatch-service.js";
import { PetHostActionReceiptStore } from "../packages/desktop/src/main/pet/pet-host-action-receipts.js";
import { enrichPetChatReplyWithHostActions } from "../packages/desktop/src/main/pet/host-action-reply.js";
import { renderQrPng } from "../packages/desktop/src/main/qr-png.js";

// What the owner sees of an IM turn (the reply the host confirmed) is a row of
// Mimi's chat log, never a line of her transcript. A reload (worker restart,
// idle eviction) must replay exactly the history the live Engine was sending,
// otherwise the prompt prefix and its cache fork.
type Step = (request: CreateMessageOptions) => LLMResponse;
type Script = { steps: Step[]; requests: CreateMessageOptions[] };
const scripts = new Map<string, Script>();
const cleanups: Array<() => void | Promise<void>> = [];
const provider = "mimi-restart-transcript-replay";

class ScriptedClient extends LLMClientBase {
  protected initClient(): void {}
  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const script = scripts.get(this.model)!;
    // Auxiliary requests (titles, tool summaries) carry no tools.
    if (!options.tools?.length) {
      return {
        text: "aux",
        toolCalls: [],
        stopReason: "stop",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    }
    script.requests.push({ ...options, messages: structuredClone(options.messages) });
    const step = script.steps.shift();
    if (!step) throw new Error("Unexpected model round");
    const result = step(options);
    this.recordUsage(result.usage!, options);
    return result;
  }
}
registerProvider(provider, ScriptedClient);

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  scripts.clear();
});

let toolCounter = 0;
function gatewayReply(text: string): LLMResponse {
  return {
    text: "",
    toolCalls: [{ id: `tool-${++toolCounter}`, toolName: "GatewayReply", args: { text } }],
    stopReason: "tool_use",
    usage: { promptTokens: 10, completionTokens: 1, totalTokens: 11 },
  };
}

function createHarness(enableImmediate = false) {
  const dir = mkdtempSync(join(tmpdir(), "mimi-restart-transcript-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const sessionsRootDir = join(dir, "sessions");
  const model = crypto.randomUUID();
  const script: Script = { steps: [], requests: [] };
  scripts.set(model, script);
  const sessionId = "pet-restart";
  const tasks = new Map<string, PetLongTask>();
  const launches: string[] = [];
  const workEdits: Record<string, unknown>[] = [];
  let replyConfirmations = 0;
  const managerTools: Extract<StreamEvent, { type: "tool_result" }>[] = [];

  // The worker process: replaced wholesale by `restartWorker`, while desktop
  // main (dispatcher, gateway) survives, as in production.
  let worker: { client: AgentClient; close: () => Promise<void> } | undefined;
  let outbound: ((line: string, entry: { sessionId: string; event: unknown }) => void) | undefined;
  const startWorker = () => {
    const pet = createPetModule();
    const manager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: (slice) => {
        const engine = new Engine({
          ...slice,
          llm: { provider, model, apiKey: "offline-fixture" } as never,
          cwd: dir,
          modules: [pet],
          sessionStorageDir: sessionsRootDir,
          settingsScope: "isolated",
          maxTurns: 20,
        });
        (engine as any).hooks.clear();
        return engine;
      },
    });
    const [serverTransport, clientTransport] = createInProcessTransport();
    const server = new AgentServer({
      chatManager: manager,
      transport: serverTransport,
      ...(enableImmediate && { composition: compileComposition({ modules: [pet] }) }),
    });
    const client = new AgentClient({ transport: clientTransport });
    client.onStreamEvent((event) => {
      if (event.event.type === "tool_result") managerTools.push(event.event);
      outbound?.("", event);
    });
    if (enableImmediate) {
      client.onApprovalRequest((id, request, meta) => {
        if (
          request.toolName !== "__host_action__" ||
          request.args.action !== PET_IMMEDIATE_DELEGATION
        )
          return;
        void dispatcher
          .requestImmediateDelegation(
            meta!.sessionId!,
            request.args.args as Record<string, unknown>,
          )
          .then(
            (answer) =>
              client.approve(meta!.sessionId!, id, {
                approved: true,
                answer: JSON.stringify(answer),
              }),
            (error: Error) =>
              client.approve(meta!.sessionId!, id, { approved: false, reason: error.message }),
          );
      });
    }
    worker = {
      client,
      close: async () => {
        server.close();
        client.close();
        await manager.closeAll();
      },
    };
  };
  startWorker();
  cleanups.push(async () => worker?.close());

  const dispatcher = new PetDispatchService({
    metadata: { ensure: async () => ({ petSessionId: sessionId }) },
    aggregator: {
      getSnapshot: () => ({
        version: 1,
        generation: 1,
        observedAt: 0,
        workerState: "active",
        sessions: [],
        pending: [],
      }),
      resolveNavigation: async () => ({ status: "not-found" }),
    },
    worker: {
      subscribeOutbound: (listener) => {
        outbound = listener;
        return () => {
          outbound = undefined;
        };
      },
      requestWorker: async (method, params) => {
        if (enableImmediate && method === "agent/queuedInput") {
          const task = [...tasks.values()].find(
            (row) =>
              row.sessionId === params.sessionId &&
              row.clientMessageId === params.expectedClientMessageId,
          );
          if (task && params.action === "inspect") {
            return { ok: true, result: { revision: "fixture-queued-v1" } };
          }
          if (task && params.revision === "fixture-queued-v1") {
            workEdits.push(params);
            return { ok: true, result: { accepted: true, version: 2 } };
          }
          throw Error("Queued input identity was not confirmed");
        }
        try {
          const client = worker!.client;
          const result =
            method === "agent/run"
              ? await client.run(params as unknown as RunParams)
              : await client.requestExtension(method, params);
          return { ok: true, result };
        } catch (error) {
          return { ok: false, message: String(error) };
        }
      },
    },
    hostCwd: dir,
    sessionsRootDir,
    listWorkspaces: async () => [{ name: "CodeShell", path: dir }],
    listReusableSessions: async () => [],
    startWorkSession: async (request) => {
      if (!enableImmediate) throw new Error("no delegation in this fixture");
      const id = request.clientMessageId;
      const task = {
        ...createPetLongTask({
          id: petDelegationTaskId(id),
          originClientMessageId: id,
          requestClientMessageId: request.requestClientMessageId,
          objective: request.task,
          workspacePath: request.workspacePath,
          sessionId: petDelegationSessionId(id),
          clientMessageId: petDelegationClientMessageId(id),
          at: 1,
        }),
        startedAt: 2,
      };
      tasks.set(task.id, task);
      launches.push(id);
      return { taskId: task.id, sessionId: task.sessionId, cwd: dir };
    },
    ...(enableImmediate && {
      longTasks: {
        context: () => ({}),
        get: async (id: string) => tasks.get(id),
        recordQueuedInput: async () => undefined,
      },
    }),
    hostActionReceipts: new PetHostActionReceiptStore(join(dir, "receipts.json")),
    hostActions: {
      gatewayReply: async (payload) => {
        replyConfirmations++;
        return { text: payload.text };
      },
    },
    segmentController: {
      beginTurn: async () => undefined,
      requestContextClear: async () => {},
      completeSegmentClosure: async () => {},
      onDelegationClosed: async () => {},
    },
  });
  const sent: string[] = [];
  const adapter: ChannelAdapter = {
    channel: "wechat",
    capabilities: BUILTIN_CHANNEL_CAPABILITIES.wechat,
    run: async () => {},
    send: async (_target, message) => {
      sent.push(message.text ?? "");
    },
  };
  const gateway = new ChatGateway({ adapters: [adapter] });
  let lastCommand: Parameters<typeof dispatcher.dispatch>[0];
  gateway.use(
    createMimiPetChat({
      desktop: {
        // Mirrors desktop main's IM handler: dispatch, then render the reply the
        // host confirmed. Its chat row goes to the chat log, not the transcript.
        petChat: async (input) => {
          const origin = input.origin!;
          const clientMessageId = `im:wechat:${createHash("sha256")
            .update([origin.channel, origin.target, origin.senderId, origin.messageId].join("\0"))
            .digest("hex")}`;
          lastCommand = {
            type: "chat",
            message: input.message,
            clientMessageId,
            source: { kind: "im-gateway", ...origin },
          };
          const result = await dispatcher.dispatch(lastCommand);
          if (!result.ok || result.type !== "chat") throw new Error("dispatch failed");
          const run = result.result as { text?: string };
          const enriched = await enrichPetChatReplyWithHostActions(
            result.authoritativeReply ?? run.text ?? "",
            result.hostActions,
            {
              qrDir: join(dir, "qr"),
              renderQrPng,
              authoritativeBaseText: Boolean(result.authoritativeReply),
              attachmentKinds: [],
            },
          );
          return { ...enriched, petSessionId: result.petSessionId };
        },
      },
    }),
  );
  return {
    script,
    sent,
    launches,
    workEdits,
    managerTools,
    workspaceId: workspaceIdForPath(dir),
    get replyConfirmations() {
      return replyConfirmations;
    },
    replayLast: () => dispatcher.dispatch(lastCommand),
    transcriptRows: () =>
      readFileSync(join(sessionsRootDir, sessionId, "transcript.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> }),
    restartWorker: async () => {
      await worker!.close();
      startWorker();
    },
    say: (text: string, messageId: string) =>
      gateway.dispatch(adapter, {
        channel: "wechat",
        target: "owner-chat",
        senderId: "owner",
        text,
        messageId,
      }),
  };
}

/** Number of leading messages two requests share byte for byte. */
function sharedPrefix(a: CreateMessageOptions, b: CreateMessageOptions): number {
  let index = 0;
  while (
    index < a.messages.length &&
    index < b.messages.length &&
    JSON.stringify(a.messages[index]) === JSON.stringify(b.messages[index])
  )
    index += 1;
  return index;
}

async function runConversation(restartBeforeLastTurn: boolean) {
  const h = createHarness();
  h.script.steps.push(
    () => gatewayReply("第一条回复"),
    () => gatewayReply("第二条回复"),
    () => gatewayReply("第三条回复"),
  );
  await h.say("你好", "m1");
  await h.say("继续", "m2");
  if (restartBeforeLastTurn) await h.restartWorker();
  await h.say("再继续", "m3");
  expect(h.sent).toEqual(["第一条回复", "第二条回复", "第三条回复"]);
  expect(h.script.requests).toHaveLength(3);
  return h;
}

test("native Mimi launches two tasks, revises and withdraws exact inputs, then reuses the original receipt", async () => {
  const h = createHarness(true);
  const tool = (id: string, args: Record<string, unknown>) => ({
    id,
    toolName: "DelegateWork",
    args: { workspace_id: h.workspaceId, ...args },
  });
  const response = (toolCalls: LLMResponse["toolCalls"]): LLMResponse => ({
    ...gatewayReply("fixture"),
    toolCalls,
  });
  const result = (index: number) => JSON.parse(h.managerTools[index]!.result.result!);
  h.script.steps.push(
    () =>
      response([
        tool("launch-a", { objective: "First fixture" }),
        tool("launch-b", { objective: "Second fixture" }),
      ]),
    () =>
      response([
        tool("correct-a", {
          operation: "correct",
          work_selector: result(0).work.selector,
          objective: "Revised first",
        }),
        tool("cancel-b", {
          operation: "cancel",
          work_selector: result(1).work.selector,
          objective: "Withdraw second",
        }),
      ]),
    () => {
      expect(result(2).status).toBe("revised");
      expect(result(3).status).toBe("stopped");
      return gatewayReply("已修正第一项，撤回第二项。");
    },
  );
  await h.say("Process the two synthetic tasks", "m4-native");
  expect(h.launches).toHaveLength(2);
  expect(h.workEdits).toEqual([
    {
      sessionId: result(0).work.sessionId,
      expectedClientMessageId: result(0).work.clientMessageId,
      revision: "fixture-queued-v1",
      action: "correct",
      text: "Revised first",
    },
    {
      sessionId: result(1).work.sessionId,
      expectedClientMessageId: result(1).work.clientMessageId,
      revision: "fixture-queued-v1",
      action: "cancel",
    },
  ]);
  expect(h.sent).toEqual(["已修正第一项，撤回第二项。"]);
  expect(h.replyConfirmations).toBe(1);
  await h.restartWorker();
  expect(await h.replayLast()).toMatchObject({
    ok: true,
    result: { replayed: true },
    hostActions: [{ ok: true, result: { text: "已修正第一项，撤回第二项。" } }],
  });
  expect(h.sent).toEqual(["已修正第一项，撤回第二项。"]);
  expect(h.script.requests).toHaveLength(3);
  expect(h.launches).toHaveLength(2);
  expect(h.workEdits).toHaveLength(2);
  expect(h.replyConfirmations).toBe(1);
});

describe("Mimi transcript replay after a worker restart", () => {
  test("a reloaded Mimi replays exactly the history the live Engine was sending", async () => {
    const live = await runConversation(false);
    const reloaded = await runConversation(true);
    const [, liveSecond, liveThird] = live.script.requests;
    const [, reloadedSecond, reloadedThird] = reloaded.script.requests;

    // Nothing written for display sits in her transcript.
    expect(reloaded.transcriptRows().filter((row) => row.data.displayOnly === true)).toEqual([]);

    // The live Engine's third request extends the second request: the run
    // world stays in history, so nothing the second request sent is rewritten.
    const liveShared = sharedPrefix(liveSecond!, liveThird!);
    expect(liveShared).toBeGreaterThan(1);
    expect(liveShared).toBe(liveSecond!.messages.length);

    // A reloaded Engine shares exactly the same prefix with what the live
    // Engine sent before the restart.
    expect(sharedPrefix(reloadedSecond!, reloadedThird!)).toBe(liveShared);
    expect(reloadedThird!.messages).toHaveLength(liveThird!.messages.length);
    const roles = (request: CreateMessageOptions) => request.messages.map((m) => m.role);
    expect(roles(reloadedThird!)).toEqual(roles(liveThird!));
  });
});
