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

test.each(["flexible", "ordered", "lead", "parallel", "internal"] as const)(
  "%s team: a delayed reply wakes the lead to delegate the next task once",
  async (mode) => {
    const parallel = mode === "parallel";
    const internal = mode === "internal";
    const leadOnly = mode === "lead" || parallel || internal;
    let checks = 0;
    let answered = false;
    const cwd = mkdtempSync(join(tmpdir(), "cs-workflow-"));
    const sessionStorageDir = join(cwd, "sessions");
    const before = process.env.CODE_SHELL_HOME;
    const provider = "scripted-session-workflow-" + mode;
    const calls: string[] = [];
    const assignmentTurns: boolean[] = [];
    const stepNotices: string[] = [];
    const release = Promise.withResolvers<void>();
    const review = Promise.withResolvers<void>();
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
        if (internal && this.model === "writer") {
          const turn = checks++;
          if (turn === 0) {
            calls.push("writer");
            assignmentTurns.push(request.systemPrompt.includes("本轮是团长派单"));
            await release.promise;
            return tool("find-contact", "ToolSearch", { query: "select:TeamControl" });
          }
          if (turn === 1) return tool("ask", "CallTool", {
            name: "TeamControl", args: { action: "ask", message: "Which reference edition?" },
          });
          answered = messages.includes("edition-482");
          return stop(answered ? "draft-is-ready" : "missing lead reply");
        }
        if (this.model !== "lead") {
          calls.push(this.model);
          assignmentTurns.push(request.systemPrompt.includes("本轮是团长派单"));
          if (this.model === "writer") await release.promise;
          if (this.model === "reviewer" && leadOnly) await review.promise;
          return stop(this.model === "writer" ? "draft-is-ready" : "checked-the-draft");
        }
        const turn = turns++;
        if (request.systemPrompt.includes("当前工作流第 2/2 步")) stepNotices.push("review");
        if (request.systemPrompt.includes("所有步骤均已收到回报")) stepNotices.push("summary");
        if (internal) {
          if (turn === 2) return tool("find-reply", "ToolSearch", { query: "select:TeamControl" });
          if (turn === 3) return tool("reply", "CallTool", {
            name: "TeamControl", args: {
              action: "reply", request_id: messages.match(/team-ask-[a-f0-9-]+/)?.[0],
              message: "Use edition-482",
            },
          });
          if (turn === 4) return stop("waiting");
        }
        const next = internal ? 5 : parallel ? 1 : leadOnly ? 2 : 3;
        if (turn === 0 || (!parallel && turn === next))
          return tool("find-" + turn, "ToolSearch", { query: "select:SendMessageToSession" });
        if (turn === 1 || turn === next + 1) {
          const first = turn === 1;
          if (!first && !parallel && !messages.includes("draft-is-ready"))
            return stop("missing draft");
          return tool("send-" + turn, "CallTool", {
            name: "SendMessageToSession",
            args: {
              target_session_id: first ? "writer" : "reviewer",
              message: first
                ? "write a draft"
                : parallel
                  ? "assess risks"
                  : "review draft-is-ready",
            },
          });
        }
        if (parallel && !messages.includes("draft-is-ready")) return stop("missing draft");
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
    const mailbox = new NotificationQueue();
    const server = new AgentServer({
      transport,
      chatManager: manager,
      sessionDiskRoot: sessionStorageDir,
      notificationMailbox: mailbox,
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
      const steps = parallel ? [["writer", "reviewer"]] : [["writer"], ["reviewer"]];
      const plan = {
        teamId: "team.first-launch",
        members: ["writer", "reviewer"],
        ...(mode !== "flexible" && { steps }),
        ...(leadOnly && {
          group: {
            name: "Editorial",
            leadOnly: true,
            steps,
            roster: ["lead", "writer", "reviewer"].map((profileName) => ({
              profileName,
              label: profileName,
            })),
          },
        }),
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
      await wait(() => calls.length === (parallel ? 2 : 1));
      if (leadOnly) expect(turns).toBe(parallel ? 3 : 2);
      expect(calls).toEqual(parallel ? ["writer", "reviewer"] : ["writer"]);
      const sessions = manager.get("lead")!.engine.getSessionManager();
      expect(sessions.readSessionState("lead")?.sessionMessagePlan).toEqual(plan);
      // A member can wait hours for an answer. Age only the idle lead as if
      // its normal eviction interval had elapsed, without faking the run.
      const original = manager.get("lead")!;
      await original.settled;
      const sweep = () => {
        original.lastActivityAt = Date.now() - 5 * 60 * 60 * 1000;
        manager.sweepIdle();
        expect(manager.get("lead") === original).toBe(true);
      };
      sweep();
      await expect(manager.unloadIdleSession("lead")).rejects.toThrow("Session is not idle");
      release.resolve();
      await wait(() => calls.includes("reviewer"));
      if (leadOnly) {
        if (parallel) {
          await manager.get("writer")!.settled;
          await wait(() => mailbox.hasWakeableResults("lead"));
          sweep();
        }
        await manager.get("lead")!.settled;
        expect(turns).toBe(internal ? 7 : parallel ? 3 : 4);
        review.resolve();
      }
      await wait(() => JSON.stringify(sent).includes("workflow-finished"));
      await manager.get("lead")!.settled;
      expect(calls).toEqual(["writer", "reviewer"]);
      if (leadOnly) expect(turns).toBe(internal ? 8 : parallel ? 4 : 5);
      if (internal) expect(answered).toBe(true);
      if (parallel) {
        expect(stepNotices).toEqual(["summary"]);
        expect(mailbox.hasWakeableResults("lead")).toBe(false);
      } else if (internal) expect(stepNotices.at(-1)).toBe("summary");
      else if (mode === "lead") expect(stepNotices).toEqual(["review", "review", "summary"]);
      else if (mode === "flexible") expect(stepNotices).toEqual([]);
      else expect(stepNotices.slice(0, 2)).toEqual(["review", "review"]);
      expect(sessions.readSessionState("lead")?.sessionBrief).toBe(
        "Coordinate using SendMessageToSession.",
      );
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
          if (parallel) expect(origins).toEqual(["user", "background_wake"]);
          expect(origins.length).toBeGreaterThan(1);
          expect(origins[0]).toBe("user");
          expect(origins.slice(1).every((origin) => origin === "background_wake")).toBe(true);
        } else expect(origins).toEqual(["host_message"]);
      }
      expect(sessions.readSessionState("reviewer")?.turnCount).toBe(1);
      expect(sessions.exists("other")).toBe(false);
      expect(assignmentTurns).toEqual([true, true]);
      expect(sessions.readSessionState("reviewer")?.sessionBrief).toBeUndefined();
      // Even on the same Session, a direct follow-up is not a delegation.
      client.send({
        jsonrpc: "2.0",
        id: 2,
        method: Methods.Run,
        params: { cwd, sessionId: "reviewer", task: "Can you explain that?" },
      });
      await wait(() => sent.some((event) => event.id === 2));
      expect(sent.find((event) => event.id === 2).error).toBeUndefined();
      await manager.get("reviewer")!.settled;
      expect(assignmentTurns).toEqual([true, true, false]);
      // A completed workflow must not keep an engine resident indefinitely.
      await wait(() => !original.engineInUse?.());
      await manager.unloadIdleSession("lead");
      expect(manager.get("lead")).toBeUndefined();
    } finally {
      release.resolve();
      review.resolve();
      await Promise.all(["lead", "writer", "reviewer"].map((id) => manager.close(id)));
      server.close();
      if (before === undefined) delete process.env.CODE_SHELL_HOME;
      else process.env.CODE_SHELL_HOME = before;
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  25_000,
);
