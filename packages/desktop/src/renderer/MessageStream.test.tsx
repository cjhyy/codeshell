import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageStream } from "./MessageStream";
import type { AskUserMessage, Message, ToolMessage } from "./types";

describe("MessageStream — asynchronous question answers", () => {
  const question: AskUserMessage = {
    kind: "ask_user",
    id: "question",
    requestId: "request-1",
    question: "先处理哪一项？",
    answer: "速度与流畅度",
    multiSelect: false,
    asynchronous: true,
  };
  const echo = {
    kind: "user" as const,
    id: "answer-echo",
    clientMessageId: "ask-user-request-1",
    text: `Answer to your earlier question:\n${question.question}\n\nUser answer:\n${question.answer}`,
  };
  const tool = (id: string): ToolMessage => ({
    kind: "tool",
    id,
    toolName: "Read",
    args: "{}",
    result: "ok",
    status: "succeeded",
    startedAt: 1,
    endedAt: 2,
  });

  test("shows one answer at its later user turn, without the transport wrapper", () => {
    const messages: Message[] = [
      question,
      { kind: "assistant", id: "independent", text: "我先继续其他工作。", done: true },
      echo,
    ];
    const html = renderToStaticMarkup(<MessageStream messages={messages} />);
    expect(html.split(question.answer!).length - 1).toBe(1);
    expect(html.split(question.question).length - 1).toBe(1);
    expect(html.indexOf("我先继续其他工作。")).toBeLessThan(html.indexOf(question.answer!));
    expect(html).not.toContain("Answer to your earlier question:");
    expect(html).not.toContain("User answer:");
  });

  test("a reload without the local card still shows the answer at its user turn", () => {
    const asked: ToolMessage = {
      ...tool("ask-call"),
      toolName: "AskUserQuestionAsync",
      argsLive: { question: question.question },
      result: "Question displayed (requestId: request-1).",
      question: { status: "asked", requestId: "request-1" },
    };
    const messages: Message[] = [
      { kind: "user", id: "start", text: "继续检查" },
      asked,
      { kind: "assistant", id: "independent", text: "我先继续其他工作。", done: true },
      echo,
    ];
    const html = renderToStaticMarkup(<MessageStream messages={messages} />);
    expect(html.split(question.answer!).length - 1).toBe(1);
    expect(html.indexOf("我先继续其他工作。")).toBeLessThan(html.indexOf(question.answer!));
    expect(html).not.toContain("Answer to your earlier question:");
  });

  test("a reloaded blocking question sits before the reply that used it", () => {
    const asked: ToolMessage = {
      ...tool("blocking-call"),
      toolName: "AskUserQuestion",
      argsLive: { header: "提问测试", question: "看到卡片了吗？" },
      result: "看到了",
      question: { status: "answered", answer: "看到了" },
    };
    const messages: Message[] = [
      { kind: "user", id: "start", text: "现在再试一下提问" },
      asked,
      { kind: "assistant", id: "reply", text: "测试通过。", done: true },
    ];
    const html = renderToStaticMarkup(<MessageStream messages={messages} />);
    expect(html).toContain("看到卡片了吗？");
    expect(html.indexOf("看到了")).toBeLessThan(html.indexOf("测试通过。"));
  });

  for (const liveTurnActive of [true, false]) {
    test(`a steered answer remains visible once in a ${liveTurnActive ? "live" : "collapsed"} process`, () => {
      const messages: Message[] = [
        { kind: "user", id: "start", text: "继续检查" },
        tool("before"),
        question,
        { ...echo, injected: true, steerId: question.requestId },
        tool("after"),
        { kind: "assistant", id: "tail", text: "检查结果", done: !liveTurnActive },
      ];
      const html = renderToStaticMarkup(
        <MessageStream messages={messages} liveTurnActive={liveTurnActive} />,
      );
      expect(html).toContain('data-message-kind="process"');
      expect(html.split(question.answer!).length - 1).toBe(1);
      expect(html.split(question.question).length - 1).toBe(1);
      expect(html).not.toContain("Answer to your earlier question:");
    });
  }
});

describe("MessageStream — goal completion output", () => {
  test("keeps the final report visible when complete_goal closes the turn", () => {
    const messages: Message[] = [
      { kind: "user", id: "goal-user", text: "Review the project" },
      {
        kind: "tool",
        id: "review-tool",
        toolName: "Read",
        args: "{}",
        status: "succeeded",
        startedAt: 10,
        endedAt: 20,
      },
      {
        kind: "assistant",
        id: "final-report",
        text: "Review finished. **Six issues reproduced.**",
        done: true,
      },
      {
        kind: "tool",
        id: "complete-goal",
        toolName: "complete_goal",
        args: "{}",
        result: "目标已完成 (goal complete).",
        status: "succeeded",
        startedAt: 30,
        endedAt: 40,
      },
      { kind: "goal_progress", id: "goal-met", status: "met", round: 4 },
      {
        kind: "turn_usage",
        id: "usage",
        promptTokens: 100,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      },
    ];

    const html = renderToStaticMarkup(<MessageStream messages={messages} />);
    expect(html).toContain("Review finished.");
    expect(html).toContain("<strong>Six issues reproduced.</strong>");
    expect(html).not.toContain("complete_goal");
    expect(html).toContain('aria-expanded="false"');
  });
});

describe("MessageStream — empty streaming assistant guard", () => {
  test("hides assistant with empty text while streaming", () => {
    const messages: Message[] = [
      { kind: "user", id: "u1", text: "hi" },
      { kind: "assistant", id: "a1", text: "", done: false },
    ];
    const html = renderToStaticMarkup(<MessageStream messages={messages} />);
    expect(html).not.toContain("…");
    expect(html).toContain("hi");
  });

  test("renders assistant with non-empty streaming text", () => {
    const messages: Message[] = [{ kind: "assistant", id: "a1", text: "Hel", done: false }];
    const html = renderToStaticMarkup(<MessageStream messages={messages} />);
    expect(html).toContain("Hel");
  });

  test("renders done assistant with empty text (defensive)", () => {
    const messages: Message[] = [{ kind: "assistant", id: "a1", text: "", done: true }];
    const html = renderToStaticMarkup(<MessageStream messages={messages} />);
    expect(html).not.toContain("…");
  });
});

describe("MessageStream — empty marker suppression (no blank blocks)", () => {
  // The replay path can synthesize these with empty content; each must
  // render nothing rather than a padded blank block.
  test("hides a system message with empty text", () => {
    const messages: Message[] = [
      { kind: "user", id: "u1", text: "hi" },
      { kind: "system", id: "s1", text: "" },
    ];
    const html = renderToStaticMarkup(<MessageStream messages={messages} />);
    // No empty centered marker div beyond the user bubble.
    expect(html).not.toContain("text-center");
  });

  test("hides a thinking message with empty text", () => {
    const messages: Message[] = [
      { kind: "user", id: "u1", text: "hi" },
      { kind: "thinking", id: "t1", text: "", done: true },
    ];
    const html = renderToStaticMarkup(<MessageStream messages={messages} />);
    expect(html).not.toContain("cs-thinking");
  });

  test("still renders a thinking message that has text", () => {
    const messages: Message[] = [{ kind: "thinking", id: "t1", text: "pondering", done: true }];
    const html = renderToStaticMarkup(<MessageStream messages={messages} />);
    expect(html).toContain("思考过程");
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("aria-controls=");
    expect(html).not.toContain("pondering");
    const runningHtml = renderToStaticMarkup(
      <MessageStream messages={[{ ...messages[0], done: false } as Message]} />,
    );
    expect(runningHtml).toContain("正在思考");
  });
});

describe("MessageStream — injected system reminders", () => {
  test("renders a system reminder as folded task information, not a user bubble", () => {
    const messages: Message[] = [
      {
        kind: "user",
        id: "reminder",
        text: "<system-reminder>background task finished</system-reminder>",
        injected: true,
      },
    ];

    const html = renderToStaticMarkup(<MessageStream messages={messages} />);
    expect(html).toContain("系统任务信息");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("background task finished");
    expect(html).not.toContain("&lt;system-reminder&gt;");
  });
});

describe("MessageStream — goal extension actions", () => {
  function approachingGoal(nearest: "turns" | "stopBlocks", withTool = true): Message[] {
    return [
      {
        kind: "user",
        id: "goal-user",
        text: "继续检查项目",
        isGoal: true,
        turnTiming: { startedAt: 1, completed: false },
      },
      ...(withTool
        ? ([
            {
              kind: "tool",
              id: "goal-tool",
              toolName: "Read",
              args: "{}",
              result: "done",
              status: "succeeded",
              startedAt: 2,
              endedAt: 3,
            },
          ] satisfies Message[])
        : []),
      {
        kind: "goal_progress",
        id: "goal-limit",
        status: "approaching_limit",
        nearest,
        round: 4,
        turnsRemaining: 2,
        stopBlocksRemaining: 1,
      },
      { kind: "assistant", id: "goal-stream", text: "继续检查中", done: false },
    ];
  }

  for (const [nearest, label] of [
    ["turns", "再续 50 轮"],
    ["stopBlocks", "再续 15 次"],
  ] as const) {
    test(`live tool group retains the ${nearest} extension action`, () => {
      const html = renderToStaticMarkup(
        <MessageStream
          messages={approachingGoal(nearest)}
          liveTurnActive
          onExtendGoal={() => {}}
        />,
      );
      expect(html).toContain('aria-expanded="true"');
      expect(html).toContain(`${label}</button>`);
    });
  }

  test("callback-free grouped views retain progress without offering an action", () => {
    const html = renderToStaticMarkup(
      <MessageStream messages={approachingGoal("turns")} liveTurnActive />,
    );
    expect(html).toContain("目标接近轮次上限");
    expect(html).not.toContain("再续 50 轮");
  });

  test("a flat goal marker retains its existing extension action", () => {
    const html = renderToStaticMarkup(
      <MessageStream
        messages={approachingGoal("turns", false)}
        liveTurnActive
        onExtendGoal={() => {}}
      />,
    );
    expect(html).toContain("再续 50 轮</button>");
  });
});

describe("MessageStream — restored user attachments", () => {
  const shot = {
    kind: "image" as const,
    path: ".code-shell/attachments/s/modern-shot.png",
    absPath: "/repo/.code-shell/attachments/s/modern-shot.png",
    sessionId: "s",
    mime: "image/png",
    originalName: "modern-shot.png",
    size: 68,
  };

  test("a local session restored from the journal shows its attachment summary", () => {
    const messages: Message[] = [
      { kind: "user", id: "u1", text: "what is in this screenshot?", attachments: [shot] },
    ];
    const html = renderToStaticMarkup(<MessageStream messages={messages} />);
    expect(html).toContain("what is in this screenshot?");
    expect(html).toContain("modern-shot.png");
  });

  test("an image-only restored message still renders a user bubble", () => {
    const messages: Message[] = [{ kind: "user", id: "u1", text: "", attachments: [shot] }];
    const html = renderToStaticMarkup(<MessageStream messages={messages} />);
    expect(html).toContain("modern-shot.png");
  });
});
