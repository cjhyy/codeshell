import { afterEach, describe, expect, test } from "bun:test";
import type { AgentClient, ApprovalRequest, StreamEvent } from "@cjhyy/code-shell-core";
import { notificationQueue } from "@cjhyy/code-shell-core/internal";
import React, { act } from "react";
import { flush, mount, plainText } from "../../../../tests/render-fixtures.js";
import { forceRedraw } from "../render/index.js";
import { App } from "./App.js";
import { flushHistorySync, getTimestampedHistory } from "./input-history.js";
import { QueryGuard } from "./query-guard.js";
import { chatStore, createEntry } from "./store.js";

type StreamEnvelope = { sessionId?: string; event: StreamEvent };

class FakeAgentClient {
  private streamHandlers = new Set<(envelope: StreamEnvelope) => void>();
  private approvalHandlers = new Set<(...args: never[]) => void>();
  private transportResponse: (() => void) | undefined;
  private resolveRun:
    | ((result: {
        sessionId: string;
        text: string;
        reason: "completed";
        turnCount: number;
      }) => void)
    | undefined;

  onStreamEvent(handler: (envelope: StreamEnvelope) => void): void {
    this.streamHandlers.add(handler);
  }

  offStreamEvent(handler: (envelope: StreamEnvelope) => void): void {
    this.streamHandlers.delete(handler);
  }

  onApprovalRequest(handler: (...args: never[]) => void): void {
    this.approvalHandlers.add(handler);
  }

  offApprovalRequest(handler: (...args: never[]) => void): void {
    this.approvalHandlers.delete(handler);
  }

  onApprovalResolved(): void {}

  offApprovalResolved(): void {}

  requestApproval(request: ApprovalRequest): void {
    for (const handler of this.approvalHandlers) handler(...(["approval", request] as never[]));
  }

  async goalGetState(): Promise<null> {
    return null;
  }

  stops: unknown[][] = [];
  async cancel(...args: unknown[]): Promise<void> {
    this.stops.push(args);
  }

  run(_task: unknown, _options?: unknown, onTransportResponse?: () => void): Promise<unknown> {
    this.transportResponse = onTransportResponse;
    return new Promise((resolve) => {
      this.resolveRun = resolve;
    });
  }

  hasPendingRun(): boolean {
    return this.resolveRun !== undefined;
  }

  finishLocal(sessionId: string): void {
    this.takeLocalResponse(sessionId)();
  }

  takeLocalResponse(sessionId: string): () => void {
    const onTransportResponse = this.transportResponse;
    const resolveRun = this.resolveRun;
    if (!onTransportResponse || !resolveRun) throw new Error("expected a pending local run");
    this.transportResponse = undefined;
    this.resolveRun = undefined;
    return () => {
      onTransportResponse();
      resolveRun({ sessionId, text: "local answer", reason: "completed", turnCount: 1 });
    };
  }

  handOffToExternal(sessionId: string): void {
    const onTransportResponse = this.transportResponse;
    const resolveRun = this.resolveRun;
    if (!onTransportResponse || !resolveRun) throw new Error("expected a pending local run");
    this.transportResponse = undefined;
    this.resolveRun = undefined;

    // Match the TCP parser's same-chunk ordering: local response callback,
    // then the queued external run's early events, then the old Promise turn.
    onTransportResponse();
    this.emit(sessionId, { type: "session_started", sessionId, runId: "external", promptTokens: 0 } as StreamEvent);
    this.emit(sessionId, { type: "text_delta", text: "external early", tokens: 2 } as StreamEvent);
    resolveRun({ sessionId, text: "local answer", reason: "completed", turnCount: 1 });
  }

  emit(sessionId: string, event: StreamEvent): void {
    for (const handler of this.streamHandlers) handler({ sessionId, event });
  }
}

test("an approval names an MCP tool by its server and the tool there", async () => {
  const client = new FakeAgentClient();
  const h = mount(
    <App
      client={client as unknown as AgentClient}
      model="test-model"
      effort="medium"
      maxTurns={4}
      cwd="/tmp"
      sessionId="approval"
    />,
  );
  try {
    await flush();
    const mcp = { server: "微信", tool: "send" };
    const description = "sends a message";
    client.requestApproval({
      toolName: "MCPTool",
      mcp,
      args: {},
      description,
      riskLevel: "medium",
    });
    await flush();
    expect(plainText(h)).toContain("Yes, allow 微信 · send for this project");
  } finally {
    h.unmount();
  }
});

describe("App server-driven turn lifecycle", () => {
  afterEach(() => chatStore.clear());

  test("streaming updates the terminal transcript without rendering the App shell for each chunk", async () => {
    const guard = new QueryGuard();
    const originalSnapshot = guard.getSnapshot;
    let shellReads = 0;
    guard.getSnapshot = () => {
      shellReads++;
      return originalSnapshot();
    };
    const row = createEntry({ type: "assistant_text", text: "initial", streaming: true });
    chatStore.setEntries([row]);
    const h = mount(
      <App
        client={new FakeAgentClient() as unknown as AgentClient}
        model="test-model"
        effort="medium"
        maxTurns={4}
        cwd="/tmp"
        sessionId="stream-render"
        queryGuard={guard}
      />,
    );
    try {
      await flush();
      await flush();
      const before = shellReads;
      expect(before).toBeGreaterThan(0);
      for (let i = 1; i <= 12; i++) {
        chatStore.setEntries([
          { ...row, type: "assistant_text", text: `stream chunk ${i}`, streaming: true },
        ]);
        await flush();
      }
      expect(shellReads).toBe(before);
      forceRedraw({ stdout: h.stdout as NodeJS.WriteStream });
      expect(plainText(h)).toContain("stream chunk 12");
    } finally {
      h.unmount();
    }
  });

  test("decision journal replays do not append a second interactive prompt", async () => {
    const client = new FakeAgentClient();
    const h = mount(
      <App
        client={client as unknown as AgentClient}
        model="test-model"
        effort="medium"
        maxTurns={4}
        cwd="/tmp"
        maxContextTokens={16000}
        sessionId="journal"
        queryGuard={new QueryGuard()}
      />,
    );
    try {
      await flush();
      const before = plainText(h);
      for (const event of [
        { type: "approval_requested", requestId: "a", toolName: "Write", action: "one prompt" },
        {
          type: "approval_resolved",
          requestId: "a",
          decision: "approved",
          decidedBy: { kind: "user", surface: "mobile" },
        },
        { type: "question_closed", requestId: "q", outcome: "withdrawn" },
      ] as const) {
        client.emit("journal", event);
        client.emit("journal", event);
      }
      await flush();
      expect(plainText(h)).toBe(before);
    } finally {
      h.unmount();
    }
  });

  test("session cumulative usage never replaces provider, estimate or legacy context readings", async () => {
    const client = new FakeAgentClient();
    const actEnvironment = globalThis as typeof globalThis & {
      IS_REACT_ACT_ENVIRONMENT?: boolean;
    };
    const previousActEnvironment = Object.getOwnPropertyDescriptor(
      actEnvironment,
      "IS_REACT_ACT_ENVIRONMENT",
    );
    let harness!: ReturnType<typeof mount>;
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
    try {
      await act(async () => {
        harness = mount(
          <App
            client={client as unknown as AgentClient}
            model="test-model"
            effort="medium"
            maxTurns={4}
            cwd="/tmp"
            maxContextTokens={16_000}
            sessionId="usage-context"
            queryGuard={new QueryGuard()}
          />,
        );
      });
      for (const event of [
        { type: "usage_update", promptTokens: 1600, promptTokensSource: "provider_usage" },
        {
          type: "usage_update",
          promptTokens: 15000,
          promptTokensSource: "session_cumulative",
          cumulativePromptTokens: 15000,
        },
        { type: "usage_update", promptTokens: 4800 },
        { type: "usage_update", promptTokens: 3200, promptTokensSource: "heuristic_estimate" },
      ] as StreamEvent[]) {
        // A macrotask flush does not guarantee that React committed this update.
        await act(async () => {
          client.emit("usage-context", event);
        });
        forceRedraw({ stdout: harness.stdout as NodeJS.WriteStream });
      }
      const text = plainText(harness);
      expect(text).toContain("10% ctx");
      expect(text).toContain("30% ctx");
      expect(text).toContain("20% ctx");
      expect(text).not.toContain("94% ctx");
    } finally {
      try {
        await act(async () => {
          harness?.unmount();
        });
      } finally {
        if (previousActEnvironment) {
          Object.defineProperty(actEnvironment, "IS_REACT_ACT_ENVIRONMENT", previousActEnvironment);
        } else {
          delete actEnvironment.IS_REACT_ACT_ENVIRONMENT;
        }
      }
    }
  });

  test("finalizes buffered text and releases only the external query owner", async () => {
    const client = new FakeAgentClient();
    const queryGuard = new QueryGuard();
    chatStore.setEntries([
      createEntry({ type: "thinking" }),
      createEntry({ type: "tool_running", toolName: "Read" }),
    ]);

    const harness = mount(
      <App
        client={client as unknown as AgentClient}
        model="test-model"
        effort="medium"
        maxTurns={4}
        cwd="/tmp"
        maxContextTokens={16_000}
        sessionId="external-session"
        queryGuard={queryGuard}
      />,
    );

    try {
      await flush();
      client.emit("external-session", {
        type: "session_started",
        sessionId: "external-session",
        promptTokens: 0,
      } as StreamEvent);
      expect(queryGuard.getSnapshot()).toBe(true);

      client.emit("external-session", {
        type: "turn_model",
        id: "opus",
        name: "Opus 5.6",
        effort: "high",
      } as StreamEvent);
      client.emit("external-session", {
        type: "turn_model",
        id: "helper",
        agentId: "child",
      } as StreamEvent);
      const opened = (id: string, url: string, extra: object = {}) =>
        client.emit("external-session", {
          type: "tool_result",
          agentId: "child",
          result: { id, toolName: "WebFetch", result: "", sources: [{ url, ...extra }] },
        } as StreamEvent);
      opened("a", "https://one.example.com/a#x", { title: "One" });
      opened("b", "https://two.example.com/");
      opened("c", "https://one.example.com/a#y");
      await flush();
      // While it runs, the status line names what answers, not what is picked next.
      expect(plainText(harness)).toContain("Opus 5.6");
      client.emit("external-session", {
        type: "text_delta",
        text: "external answer",
        tokens: 2,
      } as StreamEvent);
      client.emit("external-session", { type: "turn_complete" } as StreamEvent);

      expect(queryGuard.getSnapshot()).toBe(false);
      expect(chatStore.getEntries()).toEqual([
        expect.objectContaining({
          type: "assistant_text",
          text: "external answer",
          streaming: false,
        }),
        expect.objectContaining({ subtype: "turn_duration", text: "Opus 5.6 · high" }),
        expect.objectContaining({
          subtype: "sources",
          text: "Sources 2\n1. One · https://one.example.com/a\n2. https://two.example.com/",
        }),
      ]);
      expect(
        chatStore
          .getEntries()
          .some((entry) => entry.type === "thinking" || entry.type === "tool_running"),
      ).toBe(false);
    } finally {
      harness.unmount();
    }
  });

  test("a local response cannot double-finalize the next external turn's early buffer", async () => {
    const client = new FakeAgentClient();
    const queryGuard = new QueryGuard();
    const sessionId = "handoff-session";
    const harness = mount(
      <App
        client={client as unknown as AgentClient}
        model="test-model"
        effort="medium"
        maxTurns={4}
        cwd="/tmp"
        maxContextTokens={16_000}
        sessionId={sessionId}
        prefill="start local"
        queryGuard={queryGuard}
      />,
    );

    try {
      await flush();
      harness.stdin.write("\r");
      await flush();
      expect(client.hasPendingRun()).toBe(true);

      client.emit(sessionId, {
        type: "session_started",
        sessionId,
        promptTokens: 0,
      } as StreamEvent);
      client.emit(sessionId, {
        type: "text_delta",
        text: "local answer",
        tokens: 2,
      } as StreamEvent);
      client.handOffToExternal(sessionId);
      await flush();
      await flush();

      expect(queryGuard.getSnapshot()).toBe(true);
      const externalBeforeTerminal = chatStore
        .getEntries()
        .find((entry) => entry.type === "assistant_text" && entry.text.includes("external early"));
      if (externalBeforeTerminal?.type === "assistant_text") {
        expect(externalBeforeTerminal.streaming).toBe(true);
      }

      client.emit(sessionId, { type: "turn_complete" } as StreamEvent);
      expect(queryGuard.getSnapshot()).toBe(false);
      expect(
        chatStore
          .getEntries()
          .filter((entry) => entry.type === "assistant_text")
          .map((entry) => ({ text: entry.text, streaming: entry.streaming })),
      ).toEqual([
        { text: "local answer", streaming: false },
        { text: "external early", streaming: false },
      ]);
    } finally {
      harness.unmount();
    }
  });

  test("a scoped external stop holds the next input until the terminal event", async () => {
    const client = new FakeAgentClient();
    const queryGuard = new QueryGuard();
    const sessionId = "external-cancel-session";
    const harness = mount(
      <App
        client={client as unknown as AgentClient}
        model="test-model"
        effort="medium"
        maxTurns={4}
        cwd="/tmp"
        maxContextTokens={16_000}
        sessionId={sessionId}
        prefill="start queued local"
        queryGuard={queryGuard}
      />,
    );

    try {
      await flush();
      client.emit(sessionId, {
        type: "session_started", runId: "external",
        sessionId,
        promptTokens: 0,
      } as StreamEvent);
      await flush();
      expect(queryGuard.getSnapshot()).toBe(true);

      harness.stdin.write("\x1b");
      await new Promise((resolve) => setTimeout(resolve, 75));
      await flush();
      expect(queryGuard.getSnapshot()).toBe(true);
      expect(client.stops).toEqual([[sessionId, "user-cancel", "external"]]);

      harness.stdin.write("\r");
      await flush();
      expect(client.hasPendingRun()).toBe(false);
      expect(queryGuard.getSnapshot()).toBe(true);

      client.emit(sessionId, {
        type: "text_delta",
        text: "cancelled external late text",
        tokens: 3,
      } as StreamEvent);
      client.emit(sessionId, {
        type: "turn_complete", reason: "aborted_streaming", runId: "external",
      } as StreamEvent);
      await flush();
      expect(client.hasPendingRun()).toBe(true);

      client.emit(sessionId, {
        type: "session_started",
        sessionId,
        promptTokens: 0,
      } as StreamEvent);
      client.emit(sessionId, {
        type: "text_delta",
        text: "queued local answer",
        tokens: 3,
      } as StreamEvent);
      client.finishLocal(sessionId);
      await flush();
      await flush();

      expect(queryGuard.getSnapshot()).toBe(false);
      const entries = chatStore.getEntries();
      expect(
        entries.some((entry) => JSON.stringify(entry).includes("cancelled external late")),
      ).toBe(true);
      expect(
        entries.some(
          (entry) =>
            entry.type === "assistant_text" &&
            entry.text === "queued local answer" &&
            entry.streaming === false,
        ),
      ).toBe(true);
    } finally {
      harness.unmount();
    }
  });
});

describe("Esc input history ownership", () => {
  const sessionId = "history-session";
  const escape = "\x1b[27u"; // An unambiguous Escape key, without a lone ESC timer.
  let harness: ReturnType<typeof mount>;

  afterEach(() => {
    harness?.unmount();
    notificationQueue.drainAll(sessionId);
    chatStore.clear();
  });

  async function interact(action: () => void) {
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previous = env.IS_REACT_ACT_ENVIRONMENT;
    env.IS_REACT_ACT_ENVIRONMENT = true;
    try {
      await act(async () => {
        action();
        await flush();
      });
    } finally {
      if (previous === undefined) delete env.IS_REACT_ACT_ENVIRONMENT;
      else env.IS_REACT_ACT_ENVIRONMENT = previous;
    }
  }

  function press(input: string) {
    return interact(() => harness.stdin.write(input));
  }

  async function startTurn(client: FakeAgentClient, runId = "local") {
    await interact(() => client.emit(sessionId, {
      type: "session_started", sessionId, runId, promptTokens: 0,
    }));
  }

  async function endStopped(client: FakeAgentClient, runId = "local") {
    await interact(() => client.emit(sessionId, {
      type: "turn_complete", reason: "aborted_streaming", runId,
    } as StreamEvent));
  }

  async function startLocal(prefill: string) {
    const client = new FakeAgentClient();
    const guard = new QueryGuard();
    await interact(() => {
      harness = mount(
        <App
          client={client as unknown as AgentClient}
          model="test-model"
          effort="medium"
          maxTurns={4}
          cwd={process.env.CODE_SHELL_TEST_HOME!}
          maxContextTokens={16_000}
          sessionId={sessionId}
          prefill={prefill}
          queryGuard={guard}
        />,
      );
    });
    await press("\r");
    expect(client.hasPendingRun()).toBe(true);
    flushHistorySync();
    return { client, guard };
  }

  function displays() {
    return getTimestampedHistory().map((entry) => entry.display);
  }

  async function reloadedDisplays() {
    const history: typeof import("./input-history.js") = await import(
      `./input-history.ts?reload=${Math.random()}`
    );
    return history.getTimestampedHistory().map((entry) => entry.display);
  }

  test("cancelling an external turn preserves the completed local submission", async () => {
    const input = "completed before external";
    const { client, guard } = await startLocal(input);
    await interact(() => client.handOffToExternal(sessionId));
    expect(guard.getSnapshot()).toBe(true);
    expect(displays()).toContain(input);
    await press(escape);
    expect(guard.getSnapshot()).toBe(true);
    await endStopped(client, "external");
    expect(guard.getSnapshot()).toBe(false);
    expect(displays()).toContain(input);
    expect(await reloadedDisplays()).toContain(input);
  });

  test("a background completion belongs to the Host and has no local input to undo", async () => {
    const input = "completed before notification";
    const { client, guard } = await startLocal(input);
    await interact(() => client.finishLocal(sessionId));
    await interact(() => {
      notificationQueue.enqueue(
        {
          agentId: "a1",
          description: "task",
          status: "completed",
          finalText: "done",
          enqueuedAt: 1,
        },
        sessionId,
      );
    });
    expect(client.hasPendingRun()).toBe(false);
    expect(notificationQueue.getSnapshot(sessionId)).toHaveLength(1);
    await press(escape);
    expect(guard.getSnapshot()).toBe(false);
    expect(displays()).toContain(input);
  });

  test("an unrecorded exact slash command cannot undo the previous input", async () => {
    const input = "completed before loop";
    const { client, guard } = await startLocal(input);
    await interact(() => client.finishLocal(sessionId));
    await press("/loop");
    await press("\r");
    expect(client.hasPendingRun()).toBe(true);
    expect(displays()).not.toContain("/loop");
    await startTurn(client);
    await press(escape);
    expect(guard.getSnapshot()).toBe(true);
    await endStopped(client);
    await interact(() => client.finishLocal(sessionId));
    expect(guard.getSnapshot()).toBe(false);
    expect(displays()).toContain(input);
  });

  test.each(["queued input", "/force next", "/goal next", "/loop next", "/init next"])(
    "Esc undoes the running input and keeps %s bound to its own turn",
    async (queued) => {
      const input = `running before ${queued}`;
      const { client, guard } = await startLocal(input);
      await startTurn(client);
      const lateResponse = client.takeLocalResponse(sessionId);
      await press(queued);
      await press("\r");
      flushHistorySync();
      expect(displays()).toContain(queued);
      expect(client.hasPendingRun()).toBe(false);
      await press(escape + escape);
      expect(displays()).toContain(input);
      expect(guard.getSnapshot()).toBe(true);
      await endStopped(client);
      await interact(lateResponse);
      expect(displays()).not.toContain(input);
      expect(displays()).toContain(queued);
      const persisted = await reloadedDisplays();
      expect(persisted).not.toContain(input);
      expect(persisted).toContain(queued);
      expect(client.hasPendingRun()).toBe(false);
      await press("/queue resume");
      await press("\r");
      expect(client.hasPendingRun()).toBe(true);
      await startTurn(client, "next");
      expect(guard.getSnapshot()).toBe(true);
      await press(escape);
      await endStopped(client, "next");
      await interact(() => client.finishLocal(sessionId));
      expect(guard.getSnapshot()).toBe(false);
      expect(displays()).not.toContain(queued);
      expect(await reloadedDisplays()).not.toContain(queued);
    },
  );
});

test("failed model fallback revokes flushed prose, pending buffers and tool placeholders before the complete replacement", async () => {
  const client = new FakeAgentClient();
  const queryGuard = new QueryGuard();
  const sessionId = "stream-fallback-session";
  chatStore.setEntries([
    createEntry({ type: "assistant_text", text: "previous completed answer", streaming: false }),
  ]);
  const harness = mount(
    <App
      client={client as unknown as AgentClient}
      model="test-model"
      effort="medium"
      maxTurns={4}
      cwd="/tmp"
      maxContextTokens={16_000}
      sessionId={sessionId}
      queryGuard={queryGuard}
    />,
  );
  try {
    await flush();
    client.emit(sessionId, { type: "session_started", sessionId, promptTokens: 0 });
    client.emit(sessionId, { type: "stream_request_start", turnNumber: 1, messageId: "fallback" });
    client.emit(sessionId, { type: "thinking_delta", text: "failed thought" });
    client.emit(sessionId, { type: "text_delta", text: "failed flushed partial" });
    client.emit(sessionId, {
      type: "tool_use_start",
      toolCall: { id: "unexecuted", toolName: "Read", args: {} },
    });
    await flush();
    client.emit(sessionId, { type: "text_delta", text: "failed pending partial" });
    client.emit(sessionId, { type: "tombstone", messageId: "fallback" });
    client.emit(sessionId, { type: "tombstone", messageId: "unexecuted" });
    client.emit(sessionId, { type: "stream_request_start", turnNumber: 1, messageId: "fallback" });
    client.emit(sessionId, { type: "thinking_delta", text: "complete replacement thought" });
    client.emit(sessionId, { type: "text_delta", text: "complete replacement answer" });
    client.emit(sessionId, { type: "turn_complete", reason: "completed" });
    await flush();
    expect(chatStore.getEntries()).toEqual([
      expect.objectContaining({
        type: "assistant_text",
        text: "previous completed answer",
        streaming: false,
      }),
      expect.objectContaining({
        type: "assistant_text",
        text: "complete replacement answer",
        streaming: false,
      }),
    ]);
    expect(queryGuard.getSnapshot()).toBe(false);
  } finally {
    harness.unmount();
    chatStore.clear();
  }
});

test("a reply that breaks off stays above its error, without the call that never ran", async () => {
  const client = new FakeAgentClient();
  const sessionId = "broken-reply-session";
  const harness = mount(
    <App
      client={client as unknown as AgentClient}
      model="test-model"
      effort="medium"
      maxTurns={4}
      cwd="/tmp"
      maxContextTokens={16_000}
      sessionId={sessionId}
      queryGuard={new QueryGuard()}
    />,
  );
  try {
    await flush();
    client.emit(sessionId, { type: "session_started", sessionId, promptTokens: 0 });
    client.emit(sessionId, { type: "stream_request_start", turnNumber: 1, messageId: "step-1" });
    client.emit(sessionId, {
      type: "tool_use_start",
      toolCall: { id: "call-0", toolName: "Read", args: { file_path: "ran" } },
    });
    client.emit(sessionId, {
      type: "tool_result",
      result: { id: "call-0", toolName: "Read", result: "content" },
    });
    client.emit(sessionId, { type: "stream_request_start", turnNumber: 2, messageId: "step-2" });
    client.emit(sessionId, { type: "text_delta", text: "The answer begins " });
    client.emit(sessionId, {
      type: "tool_use_start",
      toolCall: { id: "call-0", toolName: "Write", args: {} },
    });
    client.emit(sessionId, { type: "text_delta", text: "and goes on" });
    client.emit(sessionId, { type: "tombstone", messageId: "call-0" });
    client.emit(sessionId, { type: "error", error: "connection lost" });
    client.emit(sessionId, { type: "turn_complete", reason: "model_error" });
    await flush();
    expect(chatStore.getEntries()).toEqual([
      expect.objectContaining({ type: "tool_start", args: { file_path: "ran" } }),
      expect.objectContaining({ type: "tool_result", toolName: "Read" }),
      expect.objectContaining({ type: "assistant_text", text: "The answer begins " }),
      expect.objectContaining({ type: "assistant_text", text: "and goes on" }),
      expect.objectContaining({ type: "error" }),
    ]);
  } finally {
    harness.unmount();
    chatStore.clear();
  }
});
