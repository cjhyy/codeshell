import { expect, test } from "bun:test";
import { HookRegistry } from "../hooks/registry.js";
import { deriveExternalToolExposure } from "../tool-system/external-tool-exposure.js";
import { ToolExecutor } from "../tool-system/executor.js";
import { PermissionClassifier } from "../tool-system/permission.js";
import { ToolRegistry } from "../tool-system/registry.js";
import { RunToolSurface } from "../tool-system/run-tool-surface.js";
import type { ToolContext } from "../tool-system/context.js";
import type { LLMResponse, Message, StreamEvent, ToolCall } from "../types.js";
import { TurnLoop, type TurnLoopDeps } from "./turn-loop.js";

import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  summarizeTurn,
} from "../session/item-fold/index.js";

for (const mode of ["stream", "direct", "wrapper"])
  for (const kind of ["sync", "async", "spoof", "alias"]) {
    test("registered question producer " + mode + " " + kind, async () => {
      const registry = new ToolRegistry({
        builtinTools: ["ToolSearch", "AskUserQuestion", "AskUserQuestionAsync"],
      });
      const name =
        kind === "async"
          ? "AskUserQuestionAsync"
          : kind === "alias"
            ? "DeclaredPrompt"
            : "AskUserQuestion";
      if (kind === "spoof" || kind === "alias") {
        const definition = {
          ...registry.getTool("AskUserQuestion")!,
          name,
          presentation: kind === "alias" ? ("question" as const) : undefined,
        };
        registry.registerTool(definition, async () => "ordinary");
      }
      const surface = new RunToolSurface(["ToolSearch"]);
      surface.updateCatalog(registry.getToolDefinitions());
      surface.select([name]);
      const hooks = new HookRegistry();
      const executor = new ToolExecutor(
        registry,
        new PermissionClassifier([{ tool: "*", decision: "allow" }], "default"),
        hooks,
      );
      executor.setContext({
        cwd: process.cwd(),
        runToolSurface: surface,
        askUser: async (_text, opts) => {
          opts?.onOutcome?.({ status: "answered", answer: "yes" });
          return "yes";
        },
        askUserAsync: async (_text, opts) => {
          opts?.onOutcome?.({ status: "asked", requestId: "later" });
          return "receipt";
        },
      } as ToolContext);
      const args = { question: "choose" };
      const wire: ToolCall = {
        id: "producer",
        toolName: mode === "wrapper" ? "CallTool" : name,
        args: mode === "wrapper" ? { name, args } : args,
        presentation: kind === "spoof" ? "question" : "fileRead",
      };
      const response: LLMResponse = { text: "", stopReason: "tool_use", toolCalls: [wire] };
      const events: StreamEvent[] = [];
      let first = true;
      const deps: TurnLoopDeps = {
        model: {
          call: async (
            _s: unknown,
            _m: unknown,
            _t: unknown,
            emit: (event: StreamEvent) => void,
          ) => {
            if (!first) return { text: "done", toolCalls: [], stopReason: "stop" };
            first = false;
            if (mode === "direct") throw Error("synthetic stream unavailable");
            if (mode === "stream" || mode === "wrapper") {
              emit({ type: "tool_use_start", toolCall: { ...wire, args: {} } });
              emit({ type: "tool_use_args_delta", toolCallId: wire.id, args: wire.args });
            }
            return response;
          },
          callWithoutStreaming: async () => response,
          getUsage: () => ({
            records: [],
            totalPromptTokens: 0,
            totalCompletionTokens: 0,
            totalTokens: 0,
            requestCount: 0,
          }),
          getOutputTokens: () => 0,
        } as unknown as TurnLoopDeps["model"],
        toolExecutor: executor,
        contextManager: {
          manageAsync: async (messages: Message[]) => messages,
          manage: (messages: Message[]) => messages,
          recordActualUsage() {},
          shouldReactiveCompact: () => false,
        } as unknown as TurnLoopDeps["contextManager"],
        hooks,
        transcript: {
          appendToolUse() {},
          appendToolResult() {},
          appendTurnBoundary() {},
          appendMessage() {
            return { id: crypto.randomUUID() };
          },
        } as unknown as TurnLoopDeps["transcript"],
        systemPrompt: "system",
        tools: surface.snapshot(),
        runToolSurface: surface,
        sessionId: "question-turn",
        ctxOverheadStore: { get: () => 0, set: () => {} },
      };

      await new TurnLoop(deps, {
        maxTurns: 3,
        maxToolCallsPerTurn: 5,
        onStream: (e) => {
          events.push(e);
        },
      }).run([{ role: "user", content: "demo" }]);
      const starts = events.filter((e) => e.type === "tool_use_start");
      const results = events.filter((e) => e.type === "tool_result");
      expect(starts).toHaveLength(1);
      expect(results).toHaveLength(1);
      expect(starts[0]!.toolCall.toolName).toBe(name);
      const presentation = kind === "spoof" ? undefined : "question";
      expect(starts[0]!.toolCall.presentation).toBe(presentation);
      expect(results[0]!.result.presentation).toBe(presentation);
      const snapshot = createFoldSnapshot(),
        state = createFoldState("session");
      let ordinal = 0;
      for (const event of [
        { type: "session_started", sessionId: "session", promptTokens: 0 } as StreamEvent,
        ...events,
      ]) {
        if (
          !["session_started", "tool_use_start", "tool_use_args_delta", "tool_result"].includes(
            event.type,
          )
        )
          continue;
        applyFoldOps(
          snapshot,
          foldEvent(state, { ordinal: ++ordinal, event: { ...event, runId: "turn" } }),
        );
        if (event.type === "tool_result") break;
      }
      const item = snapshot.items.turn?.producer;
      expect(item?.type).toBe(kind === "spoof" ? "toolCall" : "question");
      if (kind === "async")
        expect(summarizeTurn(snapshot, "turn")[0]).toMatchObject({
          status: "waiting",
          requestId: "later",
        });
      if (kind === "sync")
        expect(item).toMatchObject({ status: "completed", answer: { text: "yes" } });
      if (kind !== "spoof") expect(JSON.stringify(item)).toContain("choose");
    });
  }

test("declaring a question does not opt either native tool into external runtime exposure", () => {
  const registry = new ToolRegistry({ builtinTools: ["AskUserQuestion", "AskUserQuestionAsync"] });
  const policy = deriveExternalToolExposure(registry);
  expect(policy.mode).toBe("allowlist");
  for (const name of ["AskUserQuestion", "AskUserQuestionAsync"]) {
    expect(registry.getTool(name)?.presentation).toBe("question");
    expect(policy.toolNames.has(name)).toBe(false);
  }
});
