import { describe, expect, test } from "bun:test";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import {
  buildStreamItems,
  processGroupActivityLabel,
  processGroupLabel,
  reconcileStreamItems,
  shouldHideBrowserRuntimeTool,
  toolGroupActivityLabel,
  type ToolGroup,
  type TurnProcessGroup,
} from "./streamGroups";
import type {
  AgentMessage,
  AssistantMessage,
  Message,
  ThinkingMessage,
  ToolMessage,
} from "../types";
import { applyStreamEvent, INITIAL_STATE } from "../types";

let idCounter = 0;
function freshId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

function user(text = "hi", createdAt?: number): Message {
  return { kind: "user", id: freshId("user"), text, createdAt };
}

/** An engine-injected user turn (steer / goal wakeup / cron续接) — carries
 *  injected:true. Such a message must NOT open a new turn boundary. */
function injectedUser(text = "steer", createdAt?: number, steerId?: string): Message {
  return { kind: "user", id: freshId("user"), text, createdAt, injected: true, steerId };
}

/** A still-streaming assistant message (done:false) — the turn hasn't finalized,
 *  so a live turn stays isLive until turn_complete. */
function streamingAssistant(text: string, createdAt?: number): AssistantMessage {
  return { kind: "assistant", id: freshId("assistant"), text, done: false, createdAt };
}

function assistant(
  text: string,
  times: { createdAt?: number; doneAt?: number } = {},
): AssistantMessage {
  return { kind: "assistant", id: freshId("assistant"), text, done: true, ...times };
}

function thinking(text = "thinking"): ThinkingMessage {
  return { kind: "thinking", id: freshId("thinking"), text, done: true };
}

function tool(
  toolName = "Read",
  startedAt = 1,
  endedAt = startedAt + 5,
  args: Record<string, unknown> = {},
): ToolMessage {
  return {
    kind: "tool",
    id: freshId("tool"),
    toolName,
    args: JSON.stringify(args),
    result: "ok",
    status: "succeeded",
    startedAt,
    endedAt,
    durationMs: endedAt - startedAt,
  };
}

describe("Browser Runtime UI projection", () => {
  test("milestones hide routine browser internals but keep navigation and visual evidence", () => {
    const snapshot = tool("browser_observe", 1, 2, { mode: "snapshot" });
    const scroll = tool("browser_act", 3, 4, { action: "scroll" });
    const navigate = tool("browser_navigate", 5, 6, { url: "https://x.test" });
    const vision = tool("browser_observe", 7, 8, { mode: "vision" });
    const takeover = tool("browser_act", 9, 10, { action: "request_takeover" });

    expect(shouldHideBrowserRuntimeTool(snapshot)).toBe(true);
    expect(shouldHideBrowserRuntimeTool(scroll)).toBe(true);
    expect(shouldHideBrowserRuntimeTool(navigate)).toBe(false);
    expect(shouldHideBrowserRuntimeTool(vision)).toBe(false);
    expect(shouldHideBrowserRuntimeTool(takeover)).toBe(false);
  });

  test("hidden removes every browser card while full preserves every call", () => {
    const hidden = {
      ...tool("browser_navigate", 1, 2, { url: "https://x.test" }),
      uiVisibility: "hidden" as const,
    };
    const full = {
      ...tool("browser_act", 3, 4, { action: "scroll" }),
      uiVisibility: "full" as const,
    };
    expect(shouldHideBrowserRuntimeTool(hidden)).toBe(true);
    expect(shouldHideBrowserRuntimeTool(full)).toBe(false);
  });

  test("milestones surface failures and NO_PROGRESS while keeping successful internals folded", () => {
    const failure = {
      ...tool("browser_act", 1, 2, { action: "scroll" }),
      result: "Error [NO_PROGRESS]: already at end",
    };
    expect(shouldHideBrowserRuntimeTool(failure)).toBe(false);
    expect(buildStreamItems([user(), failure]).some((item) => item.kind.includes("process"))).toBe(
      true,
    );
  });
});

function agent(id: string, toolCount: number, opts: { done?: boolean } = {}): AgentMessage {
  return {
    kind: "agent",
    id,
    description: "sub",
    done: opts.done ?? false,
    startedAt: 2,
    toolCalls: Array.from({ length: toolCount }, (_, i) => ({
      kind: "tool" as const,
      id: `${id}-t${i}`,
      toolName: "Read",
      args: "{}",
      status: "running" as const,
      startedAt: 2 + i,
    })),
    textBuffer: "",
    toolCount,
  };
}

function findAgentIn(items: ReturnType<typeof buildStreamItems>): AgentMessage | null {
  for (const it of items) {
    if (it.kind === "agent") return it;
    if (it.kind === "turn_process_group" || it.kind === "tool_group") {
      const f = findAgentIn(it.items as ReturnType<typeof buildStreamItems>);
      if (f) return f;
    }
  }
  return null;
}

function processGroups(items: ReturnType<typeof buildStreamItems>): TurnProcessGroup[] {
  return items.filter((item): item is TurnProcessGroup => item.kind === "turn_process_group");
}

function turnEnd(reason: "stopped" | "timeout" | "error" = "stopped"): Message {
  return { kind: "turn_end", id: freshId("turn-end"), reason };
}

describe("buildStreamItems — interrupted turn (stopped)", () => {
  // Screenshot bug: user interrupts a long turn (tools), then continues with a
  // new message. The FIRST (interrupted) turn must be marked stopped so it
  // renders flat, not behind the "已处理 Xs ⌄" fold header.
  test("an interrupted-then-continued turn keeps stopped=true", () => {
    const messages: Message[] = [
      user("do a long thing"),
      assistant("working…"),
      tool("Read", 1, 5),
      tool("Bash", 6, 9),
      turnEnd("stopped"), // user pressed Stop here
      user("actually just use the browser"), // continued in a new turn
      assistant("ok"),
      tool("browser_navigate", 20, 25),
    ];
    const items = buildStreamItems(messages);
    const groups = processGroups(items);
    // The interrupted turn's group is the first one; it must be stopped.
    expect(groups.length).toBeGreaterThanOrEqual(1);
    expect(groups[0]!.stopped).toBe(true);
  });

  test("turn_end stopped at the very tail (last turn) still marks that turn", () => {
    const messages: Message[] = [user("q"), assistant("a"), tool("Read", 1, 5), turnEnd("stopped")];
    const groups = processGroups(buildStreamItems(messages));
    expect(groups[0]!.stopped).toBe(true);
  });
});

describe("buildStreamItems", () => {
  test("keeps forwarded context before the first user message after that message is sent", () => {
    const transferred: Message = {
      kind: "context_boundary",
      id: "context-transfer",
      strategy: "summary",
      before: 0,
      after: 0,
      contextTransfer: {
        summary: "forwarded background",
        sourceSessionId: "source",
        fromEventId: "from",
        toEventId: "to",
        sourceEventCount: 2,
        estimatedTokens: 20,
      },
    };
    const items = buildStreamItems([transferred, user("follow up"), assistant("answer")]);

    expect(items.map((item) => item.kind)).toEqual(["context_boundary", "user", "assistant"]);
    expect(items[0]).toBe(transferred);
  });

  test("wraps the whole turn (lead + middle text + tools) into one process card, but leaves the final summary outside", () => {
    const lead = assistant("我先查一下。");
    const middle = assistant("目录比较大，我继续读核心入口。");
    const final = assistant("总结如下。");
    const messages: Message[] = [
      user(),
      lead,
      tool("Glob", 10, 20),
      tool("Grep", 21, 30),
      tool("Read", 31, 40),
      middle,
      tool("Read", 50, 60),
      tool("Read", 61, 70),
      final,
    ];

    const items = buildStreamItems(messages);
    // One outer card spanning [lead .. last tool]; the final summary
    // text after the last tool stays inline outside the card.
    expect(items.map((item) => item.kind)).toEqual(["user", "turn_process_group", "assistant"]);

    const groups = processGroups(items);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.toolCount).toBe(5);
    // The lead-in and the mid-run narration both live INSIDE the card.
    expect(groups[0]?.items.some((item) => item.kind === "assistant")).toBe(true);
    // The trailing summary is NOT inside the card.
    const last = items[items.length - 1];
    expect(last?.kind).toBe("assistant");
    if (last?.kind === "assistant") expect(last.text).toBe("总结如下。");
  });

  test("a trailing bookkeeping tool (UpdateAutomationMemory) does not swallow the report text before it", () => {
    // Real automation shape: search/fetch tools, then the report, then the
    // end-of-run UpdateAutomationMemory bookkeeping call. The report must
    // stay OUTSIDE the process card (visible), not folded into it.
    const report = assistant("## 每日美股晨报\n标普500 +0.30% …");
    const messages: Message[] = [
      user(),
      tool("WebSearch", 10, 20),
      tool("WebFetch", 21, 30),
      report,
      tool("UpdateAutomationMemory", 31, 40),
    ];

    const items = buildStreamItems(messages);
    // Card anchors on WebFetch (the last *real* tool); the report and the
    // bookkeeping tool both fall after it and render inline.
    const groups = processGroups(items);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.toolCount).toBe(2); // WebSearch + WebFetch only
    // The report is a top-level inline item, not buried in the card.
    const reportInline = items.some(
      (it) => it.kind === "assistant" && it.text.startsWith("## 每日美股晨报"),
    );
    expect(reportInline).toBe(true);
    // The card itself must NOT contain the report text.
    expect(
      groups[0]?.items.some(
        (it) => it.kind === "assistant" && it.text.startsWith("## 每日美股晨报"),
      ),
    ).toBe(false);
    // The bookkeeping tool still renders (it isn't hidden) — present somewhere.
    const hasBookkeeping = JSON.stringify(items).includes("UpdateAutomationMemory");
    expect(hasBookkeeping).toBe(true);
  });

  test("a turn whose ONLY tool is bookkeeping makes no process card", () => {
    const messages: Message[] = [
      user(),
      assistant("报告正文。"),
      tool("UpdateAutomationMemory", 10, 20),
    ];
    const items = buildStreamItems(messages);
    expect(processGroups(items)).toHaveLength(0);
    // Report text stays a visible top-level assistant message.
    expect(items.some((it) => it.kind === "assistant" && it.text === "报告正文。")).toBe(true);
  });

  test("a successful trailing goal completion keeps the final report outside the process card", () => {
    const read = tool("Read", 10, 20);
    const report = assistant("## 完成报告\n原来的完整输出应保持可见。");
    const completion = tool("complete_goal", 21, 30);
    const items = buildStreamItems([user(), read, report, completion]);

    expect(items.map((item) => item.kind)).toEqual(["user", "turn_process_group", "assistant"]);
    expect(items.at(-1)).toBe(report);
    expect(processGroups(items)[0]?.items).toEqual([read]);
    expect(processGroups(items)[0]?.toolCount).toBe(1);
    expect(JSON.stringify(items)).not.toContain(completion.toolName);
  });

  test("a report followed only by goal completion needs no process card", () => {
    const request = user();
    const report = assistant("全部完成，以下是交付结果。");
    const items = buildStreamItems([request, report, tool("complete_goal")]);

    expect(items).toEqual([request, report]);
    expect(processGroups(items)).toHaveLength(0);
  });

  test("completion metadata after the last goal tool does not hide the report", () => {
    const request = user();
    const report = assistant("完整最终报告。");
    const completion = tool("complete_goal", 21, 30);
    const trailing: Message[] = [
      thinking("收尾状态已记录。"),
      assistant(" \n "),
      { kind: "task_list", id: freshId("tasks"), tasks: [] },
      { kind: "goal_progress", id: freshId("goal"), status: "met", round: 3 },
      {
        kind: "turn_usage",
        id: freshId("usage"),
        promptTokens: 100,
        cacheReadTokens: 50,
        cacheCreationTokens: 0,
      },
      { kind: "system", id: freshId("system"), text: "" },
    ];

    expect(buildStreamItems([request, report, completion, ...trailing])).toEqual([
      request,
      report,
      ...trailing,
    ]);
  });

  test("a later user turn does not make the previous completion or folded report reappear", () => {
    const firstRequest = user("完成目标");
    const report = assistant("已交付的完整报告。");
    const completion = tool("complete_goal", 21, 30);
    const met: Message = {
      kind: "goal_progress",
      id: freshId("goal"),
      status: "met",
      round: 1,
    };
    const firstTurn = [firstRequest, report, completion, met];
    const nextRequest = user("再看一个问题");
    const nextAnswer = assistant("后续问题的回答。");
    const items = buildStreamItems([...firstTurn, nextRequest, tool("Read", 40, 50), nextAnswer]);

    expect(items.slice(0, 3)).toEqual(buildStreamItems(firstTurn));
    expect(items.slice(0, 3)).toEqual([firstRequest, report, met]);
    expect(processGroups(items)).toHaveLength(1);
    expect(items.at(-1)).toBe(nextAnswer);
    expect(JSON.stringify(items)).not.toContain(completion.toolName);
  });

  for (const status of ["queued", "running", "failed", "denied", "cancelled"] as const) {
    test(`keeps a trailing ${status} goal completion visible`, () => {
      const completion: ToolMessage = { ...tool("complete_goal"), status };
      const items = buildStreamItems([user(), assistant("完成前的输出。"), completion]);

      expect(processGroups(items)).toHaveLength(1);
      expect(processGroups(items)[0]?.items).toContain(completion);
      expect(processGroups(items)[0]?.toolCount).toBe(1);
    });
  }

  test("keeps an external goal rejection even when its JSON result has succeeded tool status", () => {
    for (const rejection of [
      { ok: false, message: "Goal changed or could not be saved; no completion recorded." },
      { ok: false, error: "The operation still has unverified writes." },
    ]) {
      const completion = { ...tool("complete_goal"), result: JSON.stringify(rejection) };
      const items = buildStreamItems([user(), assistant("待确认的完成报告。"), completion]);

      expect(processGroups(items)[0]?.items).toContain(completion);
    }
  });

  test("hides a successful external goal completion JSON result", () => {
    const request = user();
    const report = assistant("已交付的完整报告。");
    const completion = { ...tool("complete_goal"), result: JSON.stringify({ ok: true }) };

    expect(buildStreamItems([request, report, completion])).toEqual([request, report]);
  });

  for (const following of ["assistant", "tool"] as const) {
    test(`keeps goal completion when a later ${following} continues the turn`, () => {
      const completion = tool("complete_goal", 10, 20);
      const continuation =
        following === "assistant" ? assistant("还有后续说明。") : tool("Read", 30, 40);
      const items = buildStreamItems([user(), assistant("先前的报告。"), completion, continuation]);

      expect(JSON.stringify(items)).toContain(completion.toolName);
      expect(processGroups(items)[0]?.toolCount).toBe(following === "tool" ? 2 : 1);
      if (following === "assistant") expect(items.at(-1)).toBe(continuation);
    });
  }

  test("diagnostics and goal continuation after completion remain visible", () => {
    const following: Message[] = [
      { kind: "system", id: freshId("system"), text: "目标完成状态未能保存。" },
      turnEnd("error"),
      { kind: "goal_progress", id: freshId("goal"), status: "not_met", round: 2 },
      {
        kind: "goal_progress",
        id: freshId("goal"),
        status: "met",
        round: 2,
        waiting: { sinceMs: 100, tasks: [] },
      },
      injectedUser("<system-reminder>目标仍未完成，请继续。</system-reminder>"),
    ];
    for (const diagnostic of following) {
      const completion = tool("complete_goal", 10, 20);
      const items = buildStreamItems([user(), assistant("报告。"), completion, diagnostic]);

      expect(JSON.stringify(items)).toContain(completion.toolName);
      expect(processGroups(items)[0]?.toolCount).toBe(1);
    }
  });

  test("hiding terminal goal completion preserves the source transcript", () => {
    const completion = tool("complete_goal");
    const messages: Message[] = [user(), assistant("最终输出。"), completion];
    const before = JSON.stringify(messages);
    for (const message of messages) Object.freeze(message);
    Object.freeze(messages);

    const items = buildStreamItems(messages);

    expect(items.some((item) => item.kind === "assistant")).toBe(true);
    expect(JSON.stringify(items)).not.toContain(completion.toolName);
    expect(JSON.stringify(messages)).toBe(before);
    expect(messages.at(-1)).toBe(completion);
  });

  test("inside the outer card, adjacent tools fold into a tool_group but assistant text splits them", () => {
    const messages: Message[] = [
      user(),
      tool("Glob", 10, 20),
      tool("Grep", 21, 30),
      assistant("中间说明。"),
      tool("Read", 50, 60),
      tool("Read", 61, 70),
      assistant("结束。"),
    ];

    const groups = processGroups(buildStreamItems(messages));
    expect(groups).toHaveLength(1);
    // Outer card holds: [tool_group(2), assistant, tool_group(2)].
    const inner = groups[0]!.items;
    expect(inner.map((it) => it.kind)).toEqual(["tool_group", "assistant", "tool_group"]);
  });

  test("a tools-first live process keeps its identity when its first tool becomes a ToolGroup", () => {
    const request = user("Inspect the files");
    const first = tool("Read", 10, 20);
    const second: ToolMessage = { ...tool("Grep", 21, 30), status: "running" };
    const single = processGroups(buildStreamItems([request, first], { liveTurnActive: true }));
    const grouped = processGroups(
      buildStreamItems([request, first, second], { liveTurnActive: true }),
    );

    expect(single).toHaveLength(1);
    expect(grouped).toHaveLength(1);
    expect(single[0]!.isLive).toBe(true);
    expect(grouped[0]!.isLive).toBe(true);
    expect(single[0]!.items[0]?.kind).toBe("tool");
    expect(grouped[0]!.items[0]?.kind).toBe("tool_group");
    expect(grouped[0]!.toolCount).toBe(2);
    expect(grouped[0]!.id).toBe(single[0]!.id);
  });

  test("a replayed turn keeps its process identity when the lead-in gets new message IDs", () => {
    const read = tool("Read");
    const replay = () => buildStreamItems([user(), thinking(), assistant("Checking files."), read]);
    const [before] = processGroups(replay());
    const [after] = processGroups(replay());

    expect(after!.items[0]!.id).not.toBe(before!.items[0]!.id);
    expect(after!.id).toBe(before!.id);
  });

  test("keeps thinking transparent between adjacent tools", () => {
    const messages: Message[] = [user(), tool("Read", 10, 20), thinking(), tool("Grep", 21, 30)];

    const groups = processGroups(buildStreamItems(messages));
    expect(groups).toHaveLength(1);
    expect(groups[0]?.toolCount).toBe(2);
    expect(groups[0]?.items).toHaveLength(1);
    const inner = groups[0]?.items[0];
    expect(inner?.kind).toBe("tool_group");
    if (inner?.kind === "tool_group") {
      expect(inner.items.map((item) => item.kind)).toEqual(["tool", "thinking", "tool"]);
    }
  });

  test("a purely conversational turn (no tools) renders inline, no empty process card", () => {
    const messages: Message[] = [user(), assistant("你好，这是回答。")];
    const items = buildStreamItems(messages);
    expect(items.map((it) => it.kind)).toEqual(["user", "assistant"]);
    expect(processGroups(items)).toHaveLength(0);
  });

  test("completed assistant message makes the last turn non-live even if the bucket busy flag is stale", () => {
    const messages: Message[] = [
      user("run", 100_000),
      tool("Bash", 101_000, 102_000),
      assistant("done", { createdAt: 100_500, doneAt: 103_000 }),
    ];

    const groups = processGroups(buildStreamItems(messages, { liveTurnActive: true }));

    expect(groups).toHaveLength(1);
    expect(groups[0]!.isLive).toBe(false);
    expect(groups[0]!.durationMs).toBe(3_000);
  });

  // 渐进插入(steer / goal wakeup / cron续接)注入一条 injected user 消息时,
  // 上一正在流的轮不能被折叠:injected 消息是"当前工作的延续",不开启新轮。
  test("an injected user message does NOT fold the prior in-flight live turn", () => {
    const messages: Message[] = [
      user("run the task", 0),
      streamingAssistant("working…", 100), // NOT done yet (streaming)
      tool("Bash", 1_000, 2_000),
      injectedUser("also check the logs", 2_500), // steer spliced in mid-turn
    ];

    const groups = processGroups(buildStreamItems(messages, { liveTurnActive: true }));

    // Exactly ONE turn group, and it stays live (not folded) — the injected
    // message did not become a new turn boundary demoting the prior turn.
    expect(groups).toHaveLength(1);
    expect(groups[0]!.isLive).toBe(true);
  });

  test("a consumed mid-turn steer stays in one live group after an intermediate assistant", () => {
    const messages: Message[] = [
      user("run", 0),
      assistant("I'll inspect first.", { createdAt: 100, doneAt: 500 }),
      tool("Read", 600, 900),
      injectedUser("also check tests", 1_000, "steer-1"),
      streamingAssistant("continuing…", 1_100),
    ];

    const groups = processGroups(buildStreamItems(messages, { liveTurnActive: true }));

    expect(groups).toHaveLength(1);
    expect(groups[0]!.isLive).toBe(true);
    expect(
      groups[0]!.items.some((item) => item.kind === "user" && item.steerId === "steer-1"),
    ).toBe(true);
    expect(
      groups[0]!.items.some((item) => item.kind === "assistant" && item.text === "continuing…"),
    ).toBe(true);
  });

  // Real wakeup form: the PRIOR turn already finished (assistant done + tool),
  // THEN a cron续接 / background-completion injects a user message and a NEW
  // assistant starts streaming. That new work must render live, not be folded
  // into the already-completed prior turn's "已处理 Xs" card.
  test("an injected wakeup after a COMPLETED turn opens a new live segment (not folded)", () => {
    const messages: Message[] = [
      user("run the task", 0),
      assistant("all done", { createdAt: 100, doneAt: 3_000 }), // prior turn finished
      tool("Bash", 1_000, 2_000),
      injectedUser("background job finished", 4_000), // wakeup spliced in
      streamingAssistant("picking up the result…", 4_100), // NEW work, still streaming
    ];

    const items = buildStreamItems(messages, { liveTurnActive: true });

    // The wakeup opens a NEW segment: the prior completed turn folds into its
    // own (non-live) card, and the new streaming assistant renders inline as a
    // top-level item — NOT swallowed into the prior turn's fold card.
    const priorCard = items.find((it) => it.kind === "turn_process_group") as
      | TurnProcessGroup
      | undefined;
    expect(priorCard?.isLive).toBe(false);
    const streamingInline = items.some(
      (it) =>
        it.kind === "assistant" && (it as { text?: string }).text === "picking up the result…",
    );
    expect(streamingInline).toBe(true);
  });

  test("a real (non-injected) new user turn DOES fold the prior completed turn (regression)", () => {
    const messages: Message[] = [
      user("first task", 0),
      tool("Bash", 1_000, 2_000),
      assistant("done", { createdAt: 500, doneAt: 3_000 }),
      user("second task", 4_000), // a genuine new turn
    ];

    const groups = processGroups(buildStreamItems(messages, { liveTurnActive: true }));

    // Prior turn is a normal closed/folded group; only the new turn is live.
    expect(groups.length).toBeGreaterThanOrEqual(1);
    expect(groups[0]!.isLive).toBe(false);
  });

  test("an injected user message's text is still present in the stream (not dropped)", () => {
    const messages: Message[] = [
      user("run the task", 0),
      assistant("working…", { createdAt: 100 }),
      tool("Bash", 1_000, 2_000),
      injectedUser("also check the logs", 2_500),
    ];

    const items = buildStreamItems(messages, { liveTurnActive: true });
    const hasInjectedBubble = items.some(
      (it) => it.kind === "user" && (it as { text?: string }).text === "also check the logs",
    );
    expect(hasInjectedBubble).toBe(true);
  });

  // A mid-turn steer while the turn is still streaming lands INSIDE the live
  // turn's process group (it's not a boundary). The group card must therefore
  // render user members — regression guard for the "steer bubble disappears
  // after it's actually consumed" bug: the injected user was a group member
  // but TurnProcessGroupCard had no `user` branch, so it hit `return null`.
  test("a mid-turn injected steer bubble is carried as a member of the live group", () => {
    const messages: Message[] = [
      user("run the task", 0),
      streamingAssistant("working…", 100), // still streaming → no boundary
      tool("Bash", 1_000, 2_000),
      injectedUser("also check the logs", 2_500), // steer spliced in mid-turn
    ];

    const groups = processGroups(buildStreamItems(messages, { liveTurnActive: true }));
    expect(groups).toHaveLength(1);
    // The steer bubble must live inside the (still live) group so the card can
    // draw it — otherwise the confirmed steer visibly vanishes from the chat.
    const insideGroup = groups[0]!.items.some(
      (it) => it.kind === "user" && (it as { text?: string }).text === "also check the logs",
    );
    expect(insideGroup).toBe(true);
  });

  // The interrupted turn should render flat, not behind "已处理 Xs ⌄". The
  // process group must carry stopped=true when a trailing turn_end
  // reason="stopped" sits in the turn slice, so the card drops its fold header.
  test("marks a turn stopped when it ends with turn_end reason=stopped", () => {
    const turnEnd: Message = { kind: "turn_end", id: "te-1", reason: "stopped", elapsedMs: 4_000 };
    const messages: Message[] = [user("do it", 0), tool("Bash", 1_000, 2_000), turnEnd];
    const groups = processGroups(buildStreamItems(messages));
    expect(groups).toHaveLength(1);
    expect(groups[0]!.stopped).toBe(true);
    // The turn_end sibling stays OUTSIDE the group (rendered by TurnEndMessageView).
    expect(groups[0]!.items.some((it) => it.kind === "turn_end")).toBe(false);
  });

  test("a normally-completed turn is not marked stopped", () => {
    const messages: Message[] = [
      user("do it", 0),
      tool("Bash", 1_000, 2_000),
      assistant("done", { createdAt: 500, doneAt: 3_000 }),
    ];
    const groups = processGroups(buildStreamItems(messages));
    expect(groups).toHaveLength(1);
    expect(groups[0]!.stopped).toBeFalsy();
  });
});

describe("activity labels", () => {
  test("process group label uses the latest concrete action instead of command count or duration", () => {
    const messages: Message[] = [
      user(),
      tool("Read", 10, 20, { file_path: "/repo/src/index.ts" }),
      tool("Grep", 21, 30, { pattern: "runner.permission" }),
    ];

    const groups = processGroups(buildStreamItems(messages));
    expect(processGroupActivityLabel(groups[0]!)).toBe("已搜索 runner.permission");
  });

  test("tool group label uses the latest concrete action", () => {
    const messages: Message[] = [
      user(),
      tool("Read", 10, 20, { file_path: "/repo/src/index.ts" }),
      tool("Bash", 21, 30, { command: "bun test streamGroups.test.ts" }),
    ];

    const groups = processGroups(buildStreamItems(messages));
    const inner = groups[0]!.items[0] as ToolGroup;
    expect(toolGroupActivityLabel(inner)).toBe("已运行 bun test streamGroups.test.ts");
  });
});

describe("turn process duration", () => {
  // Bug: the process card showed "已处理 0s" whenever the turn's tools each
  // completed near-instantly (e.g. a Skill that returns in 0ms, or fast local
  // reads). The card measured ONLY the tool-execution wall span, so a turn that
  // spent its real time inside the model produced 0s. The duration should
  // reflect the WHOLE turn — from when the user sent / the assistant began to
  // when the assistant finished (doneAt) — not just the tool span.

  test("uses the user→assistant span, not the (near-zero) tool span", () => {
    // Tools are instantaneous (startedAt === endedAt) but the model spent 8s.
    const messages: Message[] = [
      user("帮我查一下", 100_000),
      tool("Skill", 105_000, 105_000), // 0ms tool
      assistant("查完了。", { createdAt: 100_500, doneAt: 108_000 }),
    ];
    const groups = processGroups(buildStreamItems(messages));
    expect(groups).toHaveLength(1);
    // 108_000 − 100_000 = 8s, not 0s from the instant tool.
    expect(groups[0]!.durationMs).toBe(8_000);
    expect(processGroupLabel(groups[0]!.durationMs)).toBe("已处理 8s");
  });

  test("falls back to the tool span when no turn timestamps are present", () => {
    // Replayed/historical transcripts carry no createdAt/doneAt — keep the
    // existing tool-span behavior so we don't regress those.
    const messages: Message[] = [user(), tool("Read", 1_000, 6_000)];
    const groups = processGroups(buildStreamItems(messages));
    expect(groups[0]!.durationMs).toBe(5_000);
  });

  test("takes the wider of turn span and tool span", () => {
    // Defensive: if a tool somehow ran past the recorded doneAt, don't shrink
    // the reported duration below the real tool wall time.
    const messages: Message[] = [
      user("go", 100_000),
      tool("Bash", 101_000, 112_000),
      assistant("done", { createdAt: 100_000, doneAt: 105_000 }),
    ];
    const groups = processGroups(buildStreamItems(messages));
    expect(groups[0]!.durationMs).toBe(12_000);
  });
});

describe("reconcileStreamItems", () => {
  test("reuses the previous group object when content is unchanged", () => {
    // Same message objects (same ids) folded twice — mirrors the app, where
    // a 50ms batch hands the SAME stable reducer messages back to the fold.
    // buildStreamItems allocates fresh group wrappers each call; reconcile
    // should hand back the previous render's wrapper so React.memo skips it.
    const msgs: Message[] = [user(), tool("Read", 10, 15), tool("Grep", 16, 20)];
    const prev = buildStreamItems(msgs);
    const next = buildStreamItems(msgs);
    const reconciled = reconcileStreamItems(prev, next);
    const prevGroup = prev.find((i) => i.kind === "turn_process_group");
    const recGroup = reconciled.find((i) => i.kind === "turn_process_group");
    expect(recGroup).toBe(prevGroup);
  });

  test("returns a fresh group object when the group content changes", () => {
    const base: Message[] = [user(), tool("Read", 10, 15), tool("Grep", 16, 20)];
    const prev = buildStreamItems(base);
    // A new tool appended this turn → different signature → no reuse.
    const next = buildStreamItems([...base, tool("Read", 21, 25)]);
    const reconciled = reconcileStreamItems(prev, next);
    const prevGroup = prev.find((i) => i.kind === "turn_process_group");
    const recGroup = reconciled.find((i) => i.kind === "turn_process_group");
    expect(recGroup).not.toBe(prevGroup);
  });

  test("does NOT reuse a stale group when an inner agent message is updated", () => {
    // A live turn containing a subagent. The agent's id is stable while its
    // toolCalls/toolCount grow as it runs. Keying the group signature only on
    // inner ids would reuse the previous (stale) group object and freeze the
    // subagent card. The signature must reflect the agent's mutable shape.
    const u = user();
    const t = tool("Bash", 1, 2);
    const built1 = buildStreamItems([u, t, agent("a1", 1)], { liveTurnActive: true });
    const recon1 = reconcileStreamItems([], built1);
    const built2 = buildStreamItems([u, t, agent("a1", 2)], { liveTurnActive: true });
    const recon2 = reconcileStreamItems(recon1, built2);
    expect(findAgentIn(recon2)?.toolCount).toBe(2);

    // Flipping to done is also a content change the card must observe.
    const built3 = buildStreamItems([u, t, agent("a1", 2, { done: true })], {
      liveTurnActive: true,
    });
    const recon3 = reconcileStreamItems(recon2, built3);
    expect(findAgentIn(recon3)?.done).toBe(true);
  });

  for (const done of [false, true]) {
    test(`exposes a child tool result while the agent is ${done ? "completed" : "running"}`, () => {
      const child = agent("a1", 1, { done });
      const messages = [user(), tool("Agent", 1, 2), child];
      const prev = buildStreamItems(messages, { liveTurnActive: true });
      const updated = applyStreamEvent(
        { ...INITIAL_STATE, messages, agentMessageIndex: { a1: 2 } },
        {
          type: "tool_result",
          agentId: "a1",
          result: { id: "a1-t0", toolName: "Read", result: "child file contents" },
        } as StreamEvent,
        () => 20,
      );
      const reconciled = reconcileStreamItems(
        prev,
        buildStreamItems(updated.messages, { liveTurnActive: true }),
      );

      expect(processGroups(reconciled)[0]).not.toBe(processGroups(prev)[0]);
      expect(findAgentIn(reconciled)?.toolCalls[0]).toMatchObject({
        status: "succeeded",
        result: "child file contents",
      });
    });
  }

  test("exposes an equal-length replacement of settled child text", () => {
    const u = user();
    const t = tool("Agent", 1, 2);
    const settled = { ...agent("a1", 1, { done: true }), text: "before" };
    const prev = buildStreamItems([u, t, settled], { liveTurnActive: true });
    const replacement = { ...settled, text: "after!" };
    const reconciled = reconcileStreamItems(
      prev,
      buildStreamItems([u, t, replacement], { liveTurnActive: true }),
    );

    expect(findAgentIn(reconciled)).toBe(replacement);
  });

  for (const done of [false, true]) {
    test(`reuses a group containing an unchanged ${done ? "settled" : "live"} child`, () => {
      const messages = [user(), tool("Agent", 1, 2), agent("a1", 1, { done })];
      const prev = buildStreamItems(messages, { liveTurnActive: true });
      const next = buildStreamItems(messages, { liveTurnActive: true });
      const reconciled = reconcileStreamItems(prev, next);

      expect(processGroups(reconciled)[0]).toBe(processGroups(prev)[0]);
    });
  }

  // An in-group steer bubble flips pending→confirmed in place (same id). The
  // group signature MUST change so the memoized card re-renders — otherwise the
  // card stays frozen at the pending render and the confirmed bubble (which
  // TurnProcessGroupCard only draws once pending is false) never appears.
  test("does NOT reuse the group when an in-group steer flips pending→confirmed", () => {
    const u = user("run", 0);
    const a = streamingAssistant("working…", 100);
    const t = tool("Bash", 1_000, 2_000);
    const pendingSteer: Message = {
      kind: "user",
      id: "steer-1",
      text: "also check logs",
      injected: true,
      pending: true,
      createdAt: 2_500,
    };
    const confirmedSteer: Message = { ...pendingSteer, pending: false };

    const prev = reconcileStreamItems(
      [],
      buildStreamItems([u, a, t, pendingSteer], { liveTurnActive: true }),
    );
    const next = buildStreamItems([u, a, t, confirmedSteer], { liveTurnActive: true });
    const reconciled = reconcileStreamItems(prev, next);
    const prevGroup = prev.find((i) => i.kind === "turn_process_group");
    const recGroup = reconciled.find((i) => i.kind === "turn_process_group");
    expect(recGroup).not.toBe(prevGroup);
  });

  test("empty previous render passes new items through unchanged", () => {
    const next = buildStreamItems([user(), tool("Read", 10, 15), tool("Grep", 16, 20)]);
    expect(reconcileStreamItems([], next)).toBe(next);
  });

  test("plain (non-group) messages pass through by their own identity", () => {
    const prev = buildStreamItems([user(), assistant("hi")]);
    const next = buildStreamItems([user(), assistant("hi")]);
    const reconciled = reconcileStreamItems(prev, next);
    // No groups to reuse → returns the new array as-is.
    expect(reconciled).toBe(next);
  });
});

test("browser steps stay together under the first tool id without copying the reply", () => {
  const open = tool("browser_navigate", 1, 2);
  const observe = tool("browser_observe", 3, 4, { mode: "snapshot" });
  const first = buildStreamItems([open])[0];
  const items = buildStreamItems([open, observe, assistant("页面已找到。后续说明。")]);
  const group = items[0];
  expect(first.kind).toBe("tool_group");
  expect(group).toMatchObject({
    kind: "tool_group",
    id: first.id,
    items: [open, observe],
    browser: true,
  });
  // The reply renders once as its own message; the activity row never repeats it.
  expect(JSON.stringify(group)).not.toContain("页面已找到");
  expect(items[1]).toMatchObject({ kind: "assistant", text: "页面已找到。后续说明。" });
});

describe("one browser task per card", () => {
  const takeover = () => tool("browser_act", 5, 6, { action: "request_takeover" });
  // Every message appears exactly once and in its original order.
  const flat = (items: unknown[]): string[] =>
    items.flatMap((item: any) =>
      item.kind === "tool_group" || item.kind === "turn_process_group"
        ? flat(item.items)
        : [item.id],
    );
  const browserCards = (items: unknown[]): any[] =>
    items.flatMap((item: any) =>
      item.kind === "turn_process_group"
        ? browserCards(item.items)
        : item.kind === "tool_group" && item.browser
          ? [item]
          : [],
    );

  test("joins the same task across the assistant's progress narration", () => {
    const ask = user("open the page");
    const open = tool("browser_navigate", 1, 2, { url: "https://a.fixture.test/" });
    const note = assistant("Opened it, checking the form.");
    const look = tool("browser_observe", 3, 4, { mode: "snapshot" });
    const hand = takeover();
    const reply = assistant("Please finish the check.");
    const messages = [ask, open, note, look, hand, reply];
    const items = buildStreamItems(messages);
    const cards = browserCards(items);
    expect(cards).toHaveLength(1);
    expect(cards[0].id).toBe(`group-${open.id}`);
    expect(cards[0].items).toEqual([open, note, look, hand]);
    // The final reply stays outside as its own message, once, in order.
    expect(items[items.length - 1]).toBe(reply);
    expect(flat(items)).toEqual(messages.map((m) => m.id));
  });

  test("keeps its id while later steps stream in, live and after completion", () => {
    const ask = user("open the page");
    const open = tool("browser_navigate", 1, 2, { url: "https://a.fixture.test/" });
    const note = assistant("Opened it.");
    const look = tool("browser_observe", 3, 4, { mode: "snapshot" });
    const ids = [
      [ask, open],
      [ask, open, note],
      [ask, open, note, look],
      [ask, open, note, look, takeover()],
    ].flatMap((messages, index) => [
      browserCards(buildStreamItems(messages, { liveTurnActive: true }))[0].id,
      browserCards(buildStreamItems(messages, { liveTurnActive: index % 2 === 0 }))[0].id,
    ]);
    expect(new Set(ids)).toEqual(new Set([`group-${open.id}`]));
  });

  test.each([
    ["another tool", () => tool("Bash", 3, 4)],
    ["a steer", () => injectedUser("also check prices", undefined, "steer-1")],
    ["a wakeup", () => injectedUser("handoff finished")],
    ["a turn end", () => ({ kind: "turn_end", id: freshId("end"), reason: "stopped" }) as Message],
    [
      "a sub-agent",
      () => ({ kind: "agent", id: freshId("agent"), description: "x", done: true }) as Message,
    ],
    ["sub-agent reasoning", () => ({ ...thinking(), agentId: "child" })],
    ["a new user turn", () => user("next")],
  ])("does not join across %s", (_label, boundary) => {
    const first = tool("browser_navigate", 1, 2, { url: "https://a.fixture.test/" });
    const between = boundary();
    const second = tool("browser_navigate", 3, 4, { url: "https://a.fixture.test/" });
    const messages = [user("go"), first, assistant("note"), between, second];
    const items = buildStreamItems(messages);
    expect(browserCards(items).map((card) => card.items[0].id)).toEqual([first.id, second.id]);
    expect(flat(items)).toEqual(messages.map((m) => m.id));
  });

  test("never puts two handoffs in one card, adjacent or across narration", () => {
    const open = tool("browser_navigate", 1, 2);
    const one = takeover();
    const two = takeover();
    const three = takeover();
    const messages = [user("go"), open, one, two, assistant("again"), three];
    const cards = browserCards(buildStreamItems(messages));
    expect(cards.map((card) => card.items.map((item: Message) => item.id))).toEqual([
      [open.id, one.id],
      [two.id],
      [three.id],
    ]);
  });

  test("a returned handoff's follow-up steps join, but not across the wakeup message", () => {
    const open = tool("browser_navigate", 1, 2);
    const hand = takeover();
    const after = tool("browser_observe", 7, 8, { mode: "snapshot" });
    const wake = injectedUser("The user returned the browser.");
    const resumed = tool("browser_observe", 9, 10, { mode: "snapshot" });
    const messages = [user("go"), open, hand, assistant("ok"), after, wake, resumed];
    const cards = browserCards(buildStreamItems(messages));
    expect(cards.map((card) => card.items[0].id)).toEqual([open.id, resumed.id]);
  });
});
