import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../engine/engine.js";
import { LLMError } from "../exceptions.js";
import { registerProvider } from "../llm/client-factory.js";
import { LLMClientBase } from "../llm/client-base.js";
import type { CreateMessageOptions } from "../llm/types.js";
import type {
  RouteSessionMessageInput,
  SessionMessageReceipt,
} from "../session/session-message.js";
import {
  buildNotificationMessage,
  NotificationQueue,
} from "../tool-system/builtin/agent-notifications.js";
import { defaultSandboxConfig } from "../tool-system/sandbox/index.js";
import type { LLMResponse, SessionState } from "../types.js";
import { createWorkspaceContext } from "../workspace/workspace-context.js";
import { ChatSessionManager, type EngineConfigSlice } from "./chat-session-manager.js";
import { AgentServer } from "./server.js";

const provider = "fake-session-message-integration";
const requests = new Map<string, CreateMessageOptions[]>();
const responseGates = new Map<string, Promise<void>>();

class SessionMessageClient extends LLMClientBase {
  protected initClient(): void {}

  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const calls = requests.get(this.model);
    if (!calls) throw new Error(`Unexpected test model: ${this.model}`);
    calls.push(options);
    const gate = responseGates.get(this.model);
    if (gate) options.onChunk?.({ type: "text", text: "Half of the records are" });
    await gate;
    const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
    this.recordUsage(usage, options);
    return {
      text: "The existing records have been read. No external data was changed.",
      toolCalls: [],
      stopReason: "stop",
      usage,
    };
  }
}

registerProvider(provider, SessionMessageClient);

// Production closeAll also reaps process-wide background shells and removes
// global agent output files. This fixture only owns its two temporary sessions.
class IsolatedSessionManager extends ChatSessionManager {
  override closeAll(): void {
    this.forEachSession((session) => void this.close(session.id));
  }
}

interface RoutingServer {
  rememberSessionSlice(sessionId: string, slice: EngineConfigSlice): void;
  routeSessionMessage(input: RouteSessionMessageInput): Promise<SessionMessageReceipt>;
}

async function fixture(authoritativeContext = true, holdResponse = false) {
  const dir = mkdtempSync(join(tmpdir(), "session-message-integration-"));
  const root = join(dir, "project");
  const sessionsDir = join(dir, "sessions");
  mkdirSync(root);
  const model = `session-message-${Date.now()}-${Math.random()}`;
  const calls: CreateMessageOptions[] = [];
  requests.set(model, calls);
  let releaseResponse = () => {};
  let failResponse = (_error: Error) => {};
  if (holdResponse) {
    responseGates.set(
      model,
      new Promise<void>((resolve, reject) => {
        releaseResponse = resolve;
        failResponse = reject;
      }),
    );
  }
  const context = createWorkspaceContext({
    projectId: "message-project",
    projectRevision: 3,
    sessionMainRootId: "message-root",
    roots: [{ id: "message-root", path: root, role: "primary" }],
  });
  const slices: EngineConfigSlice[] = [];
  const manager = new IsolatedSessionManager({
    runtime: {} as never,
    engineFactory(slice) {
      slices.push(slice);
      const engine = new Engine({
        llm: { provider, model, apiKey: "test" } as never,
        ...slice,
        cwd: slice.cwd ?? root,
        sessionStorageDir: sessionsDir,
        settingsScope: "isolated",
        enabledBuiltinTools: [],
        headless: true,
        permissionMode: "bypassPermissions",
        sandbox: defaultSandboxConfig("off"),
        // One assistant response completes on the following loop boundary.
        maxTurns: 2,
      });
      (engine as unknown as { hooks: { clear(): void } }).hooks.clear();
      return engine;
    },
  });
  const sourceSlice = {
    cwd: root,
    projectTrusted: true,
    ...(authoritativeContext ? { workspaceContext: context } : {}),
  } satisfies EngineConfigSlice;
  const source = await manager.getOrCreate("source", sourceSlice);
  const storage = source.engine.getSessionManager();
  for (const sessionId of ["source", "target"]) {
    storage.create(root, model, provider, sessionId);
    storage.updateSessionState(sessionId, {
      project: { projectId: context.projectId, mainRootId: context.sessionMainRootId },
      title: sessionId,
    });
  }
  const sent: unknown[] = [];
  const mailbox = new NotificationQueue();
  const server = new AgentServer({
    chatManager: manager,
    sessionDiskRoot: sessionsDir,
    notificationMailbox: mailbox,
    ownsBackgroundWakeups: false,
    transport: {
      send(message: unknown) {
        sent.push(message);
      },
      onMessage() {},
      close() {},
    } as never,
  });
  const routing = server as unknown as RoutingServer;
  routing.rememberSessionSlice("source", sourceSlice);
  const catalog = [
    { sessionId: "source", title: "Source", workspaceRoot: root },
    { sessionId: "target", title: "Target", workspaceRoot: root },
  ];
  const input: RouteSessionMessageInput = {
    sourceSessionId: "source",
    target: catalog[1]!,
    message: "Report only the records you have already read. Do not change external data.",
    catalog,
  };

  return {
    calls,
    context,
    failResponse,
    input,
    mailbox,
    manager,
    releaseResponse,
    routing,
    sent,
    slices,
    readTranscript: (sessionId: string) =>
      readFileSync(join(sessionsDir, sessionId, "transcript.jsonl"), "utf8"),
    readState: (sessionId: string) =>
      JSON.parse(readFileSync(join(sessionsDir, sessionId, "state.json"), "utf8")) as SessionState,
    async close() {
      releaseResponse();
      await Promise.all([manager.close("source"), manager.close("target")]);
      server.close();
      requests.delete(model);
      responseGates.delete(model);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("AgentServer cross-Session messaging with a real Engine", () => {
  test("cold-starts a project-bound target with its authoritative workspace and persists the turn", async () => {
    const f = await fixture();
    try {
      expect(f.manager.get("target")).toBeUndefined();

      const receipt = await f.routing.routeSessionMessage(f.input);
      await f.manager.get("target")?.settled;

      expect(receipt.messageId.length).toBeGreaterThan(0);
      expect(["queued", "started", "completed"]).toContain(receipt.status);
      expect(f.calls.length).toBeGreaterThan(0);
      expect(f.slices.at(-1)?.workspaceContext).toEqual(f.context);
      expect(f.readState("target")).toMatchObject({
        project: { projectId: "message-project", mainRootId: "message-root" },
        status: "completed",
        turnCount: 1,
      });
      expect(f.readTranscript("target")).toContain(f.input.message);
      expect(f.readTranscript("target")).toContain("The existing records have been read.");
      expect(f.manager.get("target")?.isBusy()).toBe(false);
    } finally {
      await f.close();
    }
  });

  test("rejects a bound target with no authoritative workspace instead of claiming delivery", async () => {
    const f = await fixture(false);
    try {
      const before = f.readTranscript("target");

      await expect(f.routing.routeSessionMessage(f.input)).rejects.toThrow(
        /WorkspaceContext|workspace/i,
      );
      await f.manager.get("target")?.settled;

      expect(f.calls).toEqual([]);
      expect(f.readTranscript("target")).toBe(before);
      expect(f.readState("target").turnCount).toBe(0);
      expect(f.manager.get("target")?.isBusy() ?? false).toBe(false);
    } finally {
      await f.close();
    }
  });

  test("returns a delayed real target reply to the source mailbox with its dispatch id", async () => {
    const f = await fixture(true, true);
    try {
      const receipt = await f.routing.routeSessionMessage(f.input);
      expect(["queued", "started"]).toContain(receipt.status);
      expect(f.manager.get("target")?.isBusy()).toBe(true);
      expect(f.mailbox.getSnapshot("source")).toEqual([]);

      f.releaseResponse();
      await f.manager.get("target")?.settled;

      expect(f.mailbox.getSnapshot("source")).toHaveLength(1);
      expect(f.mailbox.getSnapshot("source")[0]).toMatchObject({
        kind: "result",
        from: { sessionId: "target" },
        to: { sessionId: "source" },
        correlationId: receipt.messageId,
        payload: {
          workId: receipt.messageId,
          status: "completed",
          finalText: "The existing records have been read. No external data was changed.",
        },
      });
      expect(f.mailbox.getSnapshot("target")).toEqual([]);
      expect(f.readState("source").turnCount).toBe(0);
    } finally {
      await f.close();
    }
  });

  test("tells the source why a delayed target failed and what it had written", async () => {
    const f = await fixture(true, true);
    try {
      await f.routing.routeSessionMessage(f.input);
      f.failResponse(new LLMError("API error: 401 invalid api key", provider, { status: 401 }));
      await f.manager.get("target")?.settled;

      const told = buildNotificationMessage(f.mailbox.drainAll("source"));
      expect(told).toContain('status="failed"');
      expect(told).toContain("Authentication failed");
      expect(told).toContain("Half of the records are");
    } finally {
      await f.close();
    }
  });

  test("records a native plugin message without starting a turn and replays it in a later wake", async () => {
    const f = await fixture();
    const nativePlugin = {
      id: "plugin-fixture-12345678",
      wake: false,
      assertAuthorized() {},
      assertTarget() {},
    };
    try {
      const note = "[Plugin fixture]\nRetain the synthetic release checklist.";
      const saved = await f.routing.routeSessionMessage({
        ...f.input,
        message: note,
        nativePlugin,
      });
      expect(saved.status).toBe("completed");
      expect(f.calls).toEqual([]);
      expect(f.readState("target").turnCount).toBe(0);
      const noteEvents = f
        .readTranscript("target")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(noteEvents.at(-1)).toMatchObject({
        type: "message",
        data: {
          role: "user",
          content: note,
          // Plugin text is never the user's own input.
          authority: "agent",
          source: "native-plugin",
          nativePluginId: nativePlugin.id,
          clientMessageId: saved.messageId,
        },
      });
      const wake = "[Plugin fixture]\nSummarize the checklist.";
      const followUp = await f.routing.routeSessionMessage({
        ...f.input,
        message: wake,
        nativePlugin: { ...nativePlugin, wake: true },
      });
      await f.manager.get("target")?.settled;
      expect(f.readState("target").turnCount).toBe(1);
      expect(f.calls[0]?.messages).toContainEqual({ role: "user", content: note });
      expect(f.calls[0]?.messages).toContainEqual({ role: "user", content: wake });
      const followUpEvents = f
        .readTranscript("target")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(
        followUpEvents.filter(
          (event) => event.type === "message" && event.data.clientMessageId === followUp.messageId,
        ),
      ).toMatchObject([
        {
          data: {
            content: wake,
            authority: "agent",
            source: "native-plugin",
            nativePluginId: nativePlugin.id,
          },
        },
      ]);
      expect(f.mailbox.getSnapshot("source")).toEqual([]);
      expect(f.sent).toContainEqual(
        expect.objectContaining({
          params: expect.objectContaining({
            sessionId: "target",
            event: {
              type: "session_user_message",
              text: note,
              clientMessageId: saved.messageId,
              authority: "agent",
            },
          }),
        }),
      );
    } finally {
      await f.close();
    }
  });

  test("revocation while opening the target prevents native plugin mutation and wake admission", async () => {
    const f = await fixture();
    try {
      const before = f.readTranscript("target");
      let checks = 0;
      await expect(
        f.routing.routeSessionMessage({
          ...f.input,
          nativePlugin: {
            id: "plugin-fixture-12345678",
            wake: true,
            assertAuthorized() {
              if (++checks === 3) throw new Error("PERMISSION_DENIED");
            },
            assertTarget() {},
          },
        }),
      ).rejects.toThrow("PERMISSION_DENIED");
      expect(f.calls).toEqual([]);
      expect(f.readTranscript("target")).toBe(before);
      expect(f.sent).not.toContainEqual(
        expect.objectContaining({
          params: expect.objectContaining({ sessionId: "target" }),
        }),
      );
    } finally {
      await f.close();
    }
  });

  test("a plugin wake of its own busy Session starts after the active turn", async () => {
    const f = await fixture(true, true);
    try {
      const source = f.manager.get("source")!;
      const current = source.enqueueTurn("Finish this synthetic turn first.", {
        cwd: f.input.target.workspaceRoot,
        workspaceContext: f.context,
      });
      const deadline = Date.now() + 3_000;
      while (!f.calls.length && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(f.calls).toHaveLength(1);
      const text = "[Plugin fixture]\nRun the queued follow-up.";
      const receipt = await f.routing.routeSessionMessage({
        ...f.input,
        target: f.input.catalog[0]!,
        message: text,
        nativePlugin: {
          id: "plugin-fixture-12345678",
          wake: true,
          assertAuthorized() {},
          assertTarget() {},
        },
      });
      expect(receipt.status).toBe("queued");
      expect(f.calls).toHaveLength(1);
      expect(f.readTranscript("source")).not.toContain(text);
      f.releaseResponse();
      await current;
      const settleDeadline = Date.now() + 3_000;
      const requestedFollowup = () =>
        f.calls.filter((call) => call.messages.some((message) => message.content === text));
      while (!requestedFollowup().length && Date.now() < settleDeadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
      await source.settled;
      expect(requestedFollowup()).toHaveLength(1);
      const prompts = f
        .readTranscript("source")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter(
          (event) => event.type === "message" && event.data.role === "user" && !event.data.injected,
        );
      expect(prompts.map((event) => event.data.content)).toEqual([
        "Finish this synthetic turn first.",
        text,
      ]);
    } finally {
      await f.close();
    }
  });
  test("a recorded plugin message reaches the next turn of an already loaded Session", async () => {
    const f = await fixture();
    try {
      await f.routing.routeSessionMessage(f.input);
      const target = f.manager.get("target")!;
      await target.settled;
      const note = "[Plugin fixture]\nRetain the loaded-session checklist.";
      const saved = await f.routing.routeSessionMessage({
        ...f.input,
        message: note,
        nativePlugin: {
          id: "plugin-fixture-12345678",
          wake: false,
          assertAuthorized() {},
          assertTarget() {},
        },
      });
      expect(saved.status).toBe("completed");
      await target.enqueueTurn("Continue with the next synthetic step.", {
        cwd: f.input.target.workspaceRoot,
        workspaceContext: f.context,
      });
      const next = f.calls.find((call) =>
        call.messages.some(
          (message) => message.content === "Continue with the next synthetic step.",
        ),
      );
      expect(next?.messages).toContainEqual({ role: "user", content: note });
    } finally {
      await f.close();
    }
  });

  test("a plugin message for its own busy Session is recorded after the active turn", async () => {
    const f = await fixture(true, true);
    try {
      const source = f.manager.get("source")!;
      const current = source.enqueueTurn("Finish this synthetic turn first.", {
        cwd: f.input.target.workspaceRoot,
        workspaceContext: f.context,
      });
      const deadline = Date.now() + 3_000;
      while (!f.calls.length && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(f.calls).toHaveLength(1);
      const text = "[Plugin fixture]\nNote recorded mid-turn.";
      const receipt = await f.routing.routeSessionMessage({
        ...f.input,
        target: f.input.catalog[0]!,
        message: text,
        nativePlugin: {
          id: "plugin-fixture-12345678",
          wake: false,
          assertAuthorized() {},
          assertTarget() {},
        },
      });
      // Never between the running turn's tool calls and their results.
      expect(receipt.status).toBe("queued");
      expect(f.readTranscript("source")).not.toContain("Note recorded mid-turn.");
      f.releaseResponse();
      await current;
      await source.settled;
      const events = f
        .readTranscript("source")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((event) => event.type === "message");
      expect(events.at(-1)?.data).toMatchObject({
        role: "user",
        content: text,
        authority: "agent",
        clientMessageId: receipt.messageId,
      });
      expect(events.at(-2)?.data.role).toBe("assistant");
      await source.enqueueTurn("Continue after the note.", {
        cwd: f.input.target.workspaceRoot,
        workspaceContext: f.context,
      });
      const next = f.calls.find((call) =>
        call.messages.some((message) => message.content === "Continue after the note."),
      );
      expect(next?.messages).toContainEqual({ role: "user", content: text });
    } finally {
      await f.close();
    }
  });
});
