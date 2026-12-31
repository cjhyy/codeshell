import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../engine/engine.js";
import { readOutputJournal } from "../session/output-journal.js";
import { saveWorkspaceProfile } from "../profile/store.js";
import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import type { CreateMessageOptions } from "../llm/types.js";
import type { LLMResponse } from "../types.js";
import { NotificationQueue } from "../tool-system/builtin/agent-notifications.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import { AgentServer } from "./server.js";
import { createInProcessTransport } from "./transport.js";
import { Methods } from "./types.js";

test.each(["flexible", "ordered"] as const)(
  "%s team: a delayed reply wakes the lead to delegate the next task once",
  async (mode) => {
    const cwd = mkdtempSync(join(tmpdir(), "cs-workflow-"));
    const sessionStorageDir = join(cwd, "sessions");
    const before = process.env.CODE_SHELL_HOME;
    const provider = "scripted-session-workflow-" + mode;
    const calls: string[] = [];
    const release = Promise.withResolvers<void>();
    const sent: any[] = [];
    let turns = 0;
    let engines = 0;
    class Provider extends LLMClientBase {
      protected initClient() {}
      async createMessage(request: CreateMessageOptions): Promise<LLMResponse> {
        const usage = { promptTokens: 10, completionTokens: 1, totalTokens: 11 };
        this.recordUsage(usage, request);
        const stop = (text: string): LLMResponse => ({
          text,
          toolCalls: [],
          stopReason: "stop",
          usage,
        });
        const tool = (
          id: string,
          toolName: string,
          args: Record<string, unknown>,
        ): LLMResponse => ({
          text: "",
          toolCalls: [{ id, toolName, args }],
          stopReason: "tool_use",
          usage,
        });
        if (!request.tools?.length) return stop("auxiliary");
        const messages = JSON.stringify(request.messages);
        if (this.model !== "lead") {
          calls.push(this.model);
          if (this.model === "writer") await release.promise;
          return stop(this.model === "writer" ? "draft-is-ready" : "checked-the-draft");
        }
        const turn = turns++;
        if (turn === 0 || turn === 3)
          return tool("find-" + turn, "ToolSearch", { query: "select:SendMessageToSession" });
        if (turn === 1 || turn === 4) {
          const first = turn === 1;
          if (!first && !messages.includes("draft-is-ready")) return stop("missing draft");
          return tool("send-" + turn, "CallTool", {
            name: "SendMessageToSession",
            args: {
              target_session_id: first ? "writer" : "reviewer",
              message: first ? "write a draft" : "review draft-is-ready",
            },
          });
        }
        return stop(messages.includes("checked-the-draft") ? "workflow-finished" : "waiting");
      }
    }
    registerProvider(provider, Provider);
    const manager = new ChatSessionManager({
      runtime: {} as never,
      sessionStorageDir,
      engineFactory(slice) {
        const model = ["lead", "writer", "reviewer"][engines++];
        const engine = new Engine({
          ...slice,
          llm: { provider, model, apiKey: "fixture" } as never,
          cwd,
          sessionStorageDir,
          settingsScope: "isolated",
          headless: false,
          permissionMode: "bypassPermissions",
          maxTurns: 4,
        });
        (engine as any).hooks.clear();
        return engine;
      },
    });
    // Only this fixture's Sessions belong to the test.
    manager.closeAll = () => {};
    const [transport, client] = createInProcessTransport();
    client.onMessage((message) => sent.push(message));
    const server = new AgentServer({
      transport,
      chatManager: manager,
      sessionDiskRoot: sessionStorageDir,
      notificationMailbox: new NotificationQueue(),
    });
    const wait = async (ready: () => boolean) => {
      const until = Date.now() + 10_000;
      while (!ready()) {
        if (Date.now() > until) throw Error(JSON.stringify({ calls, turns, sent }).slice(-2500));
        await Bun.sleep(5);
      }
    };
    try {
      process.env.CODE_SHELL_HOME = cwd;
      for (const name of ["lead", "writer", "reviewer"]) {
        saveWorkspaceProfile({
          name,
          label: name,
          basePreset: "general",
          mainInstruction: "Your role is " + name,
          plugins: [],
          skills: [],
          agents: [],
          mcp: [],
          portableMemory: false,
        });
      }
      const plan = {
        teamId: "team.first-launch",
        members: ["writer", "reviewer"],
        ...(mode === "ordered" && { steps: [["writer"], ["reviewer"]] }),
      };
      client.send({
        jsonrpc: "2.0",
        id: 1,
        method: Methods.Run,
        params: {
          cwd,
          sessionId: "lead",
          task: "prepare and review",
          permissionMode: "bypassPermissions",
          sessionBrief: "Coordinate using SendMessageToSession.",
          profileChoice: { kind: "profile", name: "lead" },
          sessionMessagePlan: plan,
          sessionMessageTargets: ["lead", "other", "writer", "reviewer"].map((sessionId) => ({
            sessionId,
            title: sessionId,
            workspaceRoot: cwd,
            workspaceProfile: sessionId,
          })),
        },
      });
      await wait(() => sent.some((event) => event.id === 1));
      expect(sent.find((event) => event.id === 1).error).toBeUndefined();
      await wait(() => calls.length === 1);
      expect(calls).toEqual(["writer"]);
      const sessions = manager.get("lead")!.engine.getSessionManager();
      expect(sessions.readSessionState("lead")?.sessionMessagePlan).toEqual(plan);
      release.resolve();
      await wait(() => calls.includes("reviewer"));
      await wait(() => JSON.stringify(sent).includes("workflow-finished"));
      await manager.get("lead")!.settled;
      expect(calls).toEqual(["writer", "reviewer"]);
      for (const id of ["lead", "writer", "reviewer"]) {
        const state = sessions.readSessionState(id);
        expect(state?.workspaceProfile).toBe(id);
        expect(state?.sessionMessageTeamId).toBe(id === "lead" ? undefined : plan.teamId);
        // The published stream, including a fresh window replay, must know
        // which turns were direct user input and which ones were delegated.
        const origins = readOutputJournal(sessionStorageDir, id, { maxFrames: 512 }).frames.flatMap(
          ({ event }) => (event.type === "session_started" ? [event.trigger] : []),
        );
        if (id === "lead") {
          expect(origins.length).toBeGreaterThan(1);
          expect(origins[0]).toBe("user");
          expect(origins.slice(1).every((origin) => origin === "background_wake")).toBe(true);
        } else expect(origins).toEqual(["host_message"]);
      }
      expect(sessions.readSessionState("reviewer")?.turnCount).toBe(1);
      expect(sessions.exists("other")).toBe(false);
    } finally {
      release.resolve();
      await Promise.all(["lead", "writer", "reviewer"].map((id) => manager.close(id)));
      server.close();
      if (before === undefined) delete process.env.CODE_SHELL_HOME;
      else process.env.CODE_SHELL_HOME = before;
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  25_000,
);
