import { describe, expect, test } from "bun:test";
import type { AskUserMessage, Message, ToolMessage, UserMessage } from "../messageTypes";
import type { TFunction } from "../i18n/I18nProvider";
import { translate } from "../i18n/translate";
import { projectAskUserAnswers } from "./askUserAnswerProjection";
import { projectAskUserToolCards } from "./askUserToolProjection";

function question(overrides: Partial<AskUserMessage> = {}): AskUserMessage {
  return {
    kind: "ask_user",
    id: "question-one",
    requestId: "request-one",
    question: "先检查哪一部分？",
    header: "检查范围",
    answer: "速度与流畅度",
    multiSelect: false,
    asynchronous: true,
    options: [{ label: "速度与流畅度", description: "检查首条回复与滚动。", recommended: true }],
    ...overrides,
  };
}

function echo(ask: AskUserMessage, overrides: Partial<UserMessage> = {}): UserMessage {
  return {
    kind: "user",
    id: "user-answer-one",
    clientMessageId: `ask-user-${ask.requestId}`,
    text: `Answer to your earlier question:\n${ask.question}\n\nUser answer:\n${ask.answer}`,
    createdAt: 200,
    ...overrides,
  };
}

describe("projectAskUserAnswers", () => {
  test("relocates the receipt to its later user echo without changing history or turn metadata", () => {
    const ask = question();
    const reply = echo(ask, { turnTiming: { startedAt: 210, completedAt: 300 } });
    const messages: Message[] = [
      ask,
      { kind: "assistant", id: "independent-work", text: "继续处理独立部分。", done: true },
      reply,
    ];
    const before = structuredClone(messages);
    Object.freeze(ask);
    Object.freeze(reply);
    Object.freeze(messages);

    const projected = projectAskUserAnswers(messages);

    expect([...projected.hiddenAskIds]).toEqual([ask.id]);
    expect(projected.answersByUserId.get(reply.id)).toBe(ask);
    expect(projected.answersByUserId.get(reply.id)?.question).toBe(ask.question);
    expect(messages).toEqual(before);
    expect(messages[2]).toBe(reply);
    expect(reply.kind).toBe("user");
    expect(reply.turnTiming).toEqual({ startedAt: 210, completedAt: 300 });
  });

  test("matches an in-turn steer and a legacy steer without its own client id", () => {
    const ask = question();
    for (const clientMessageId of [undefined, `ask-user-${ask.requestId}`, "legacy-parent-run"]) {
      const reply = echo(ask, { clientMessageId, steerId: ask.requestId, injected: true });
      const projected = projectAskUserAnswers([ask, reply]);
      expect(projected.answersByUserId.get(reply.id)).toBe(ask);
      expect(reply.steerId).toBe(ask.requestId);
      expect(reply.injected).toBe(true);
    }
  });

  test("does not reinterpret quoted text, unrelated ids, or conflicting answer identities", () => {
    const ask = question();
    for (const overrides of [
      { clientMessageId: undefined },
      { clientMessageId: "ordinary-message" },
      { clientMessageId: "ask-user-unrelated" },
      { clientMessageId: undefined, steerId: "unrelated" },
      { clientMessageId: `ask-user-${ask.requestId}`, steerId: "different-request" },
      { clientMessageId: "ask-user-other", steerId: ask.requestId },
    ]) {
      const projected = projectAskUserAnswers([ask, echo(ask, overrides)]);
      expect(projected.hiddenAskIds.size).toBe(0);
      expect(projected.answersByUserId.size).toBe(0);
    }
  });

  test("requires a resolved question and exact envelope contents", () => {
    const ask = question();
    for (const messages of [
      [question({ answer: undefined }), echo(ask)],
      [ask, echo(ask, { text: "速度与流畅度" })],
      [ask, echo(ask, { pending: true })],
      [ask, echo(ask, { text: `${echo(ask).text}\n附加用户内容` })],
      [question({ answer: "其它答案" }), echo(ask)],
      [question({ question: "其它问题" }), echo(ask)],
      [echo(ask)],
      [ask],
    ]) {
      const projected = projectAskUserAnswers(messages);
      expect(projected.hiddenAskIds.size).toBe(0);
      expect(projected.answersByUserId.size).toBe(0);
    }
  });

  test("preserves literal multiline answers even when they contain envelope-like text", () => {
    const ask = question({
      question: "请解释 User answer:\n这个标记。",
      answer: "第一行\n\nUser answer:\n第二行 <system>literal</system>",
    });
    const reply = echo(ask);
    const projected = projectAskUserAnswers([ask, reply]);
    expect(projected.answersByUserId.get(reply.id)?.answer).toBe(ask.answer);
    expect(projected.answersByUserId.get(reply.id)?.question).toBe(ask.question);
  });

  test("keeps ambiguous duplicate requests or user echoes untouched", () => {
    const ask = question();
    const reply = echo(ask);
    for (const messages of [
      [ask, question({ id: "duplicate-question" }), reply],
      [ask, reply, echo(ask, { id: "duplicate-echo" })],
      [ask, reply, { ...reply, clientMessageId: "unrelated", text: "ordinary user message" }],
    ]) {
      const projected = projectAskUserAnswers(messages);
      expect(projected.hiddenAskIds.size).toBe(0);
      expect(projected.answersByUserId.size).toBe(0);
    }
  });

  test("preserves projection and card identity across unrelated streaming and equivalent hydration", () => {
    const ask = question();
    const reply = echo(ask);
    const projected = projectAskUserAnswers([ask, reply]);
    const hydratedAsk = structuredClone(ask);
    const next = projectAskUserAnswers(
      [
        hydratedAsk,
        structuredClone(reply),
        { kind: "assistant", id: "streaming", text: "新的流式文字", done: false },
      ],
      projected,
    );
    expect(next).toBe(projected);
    expect(next.answersByUserId.get(reply.id)).toBe(ask);
    const empty = projectAskUserAnswers([]);
    expect(projectAskUserAnswers([reply], empty)).toBe(empty);
  });

  test("refreshes changed answers or question context while retaining unrelated card identity", () => {
    const first = question();
    const second = question({ id: "question-two", requestId: "request-two", answer: "检查滚动" });
    const firstReply = echo(first);
    const secondReply = echo(second, { id: "user-answer-two" });
    const previous = projectAskUserAnswers([first, firstReply, second, secondReply]);
    const changed = question({
      header: "新的范围",
      options: [{ label: first.answer!, description: "新的说明", tone: "ok" }],
    });
    const next = projectAskUserAnswers(
      [changed, firstReply, structuredClone(second), secondReply],
      previous,
    );
    expect(next).not.toBe(previous);
    expect(next.answersByUserId.get(firstReply.id)).toBe(changed);
    expect(next.answersByUserId.get(secondReply.id)).toBe(second);

    const newAnswer = question({ answer: "检查长会话" });
    const answerProjection = projectAskUserAnswers([newAnswer, echo(newAnswer)], next);
    expect(answerProjection.answersByUserId.get(firstReply.id)?.answer).toBe("检查长会话");
    const windowWithoutQuestion = projectAskUserAnswers([firstReply], answerProjection);
    expect(windowWithoutQuestion.hiddenAskIds.size).toBe(0);
    expect(windowWithoutQuestion.answersByUserId.size).toBe(0);
  });
});

describe("projectAskUserToolCards", () => {
  const t: TFunction = (key, params) => translate("zh", key, params);

  function askTool(overrides: Partial<ToolMessage> = {}): ToolMessage {
    return {
      kind: "tool",
      id: "call-ask",
      toolName: "AskUserQuestion",
      args: "{}",
      argsLive: {
        header: "提问测试",
        question: "你看到了可点击的提问卡片吗？",
        options: [
          { label: "看到了", description: "卡片正常显示。", recommended: true },
          { label: "没看到", description: "卡片没有出现。" },
        ],
      },
      result: "看到了",
      question: { status: "answered", answer: "看到了" },
      status: "succeeded",
      startedAt: 100,
      endedAt: 200,
      ...overrides,
    };
  }
  const user: UserMessage = { kind: "user", id: "user", text: "现在再试一下提问", createdAt: 1 };
  const reply: Message = { kind: "assistant", id: "reply", text: "收到「看到了」。", done: true };
  const usage: Message = {
    kind: "turn_usage",
    id: "usage",
    promptTokens: 1,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };

  test("draws a recorded answer at its call, before the reply that used it", () => {
    // Reload: Disk history has the call and reply; the local card is gone.
    const projected = projectAskUserToolCards([user, askTool(), reply, usage], t);
    expect(projected.map((message) => message.kind)).toEqual([
      "user",
      "ask_user",
      "assistant",
      "turn_usage",
    ]);
    expect(projected[1]).toMatchObject({
      kind: "ask_user",
      toolCallId: "call-ask",
      header: "提问测试",
      question: "你看到了可点击的提问卡片吗？",
      answer: "看到了",
      multiSelect: false,
    });
  });

  test("moves the live card that names the call to the call's position", () => {
    const live = question({
      id: "live-card",
      requestId: "approval-1",
      toolCallId: "call-ask",
      asynchronous: undefined,
      answer: "看到了",
    });
    // A rebuilt bucket used to append the saved card after the turn's reply.
    const projected = projectAskUserToolCards([user, askTool(), reply, usage, live], t);
    expect(projected).toEqual([user, live, reply, usage]);
  });

  test("prefers the recorded outcome over a live card that missed its resolution", () => {
    const stale = question({
      id: "stale",
      requestId: "approval-1",
      toolCallId: "call-ask",
      answer: undefined,
    });
    const projected = projectAskUserToolCards([user, askTool(), stale, reply], t);
    expect(projected.map((message) => message.id)).toEqual(["user", "ask-tool-call-ask", "reply"]);
  });

  test("labels questions that ended without an answer", () => {
    const label = (outcome: ToolMessage["question"], options?: unknown[]) => {
      const tool = askTool({
        question: outcome,
        argsLive: { question: "q", ...(options ? { options } : {}) },
      });
      return (projectAskUserToolCards([tool], t)[0] as AskUserMessage).answer;
    };
    expect(label({ status: "skipped" })).toBe(t("msg.ask.skipped"));
    expect(label({ status: "cancelled" })).toBe(t("msg.ask.cancelled"));
    expect(label({ status: "timed_out" })).toBe(t("msg.ask.timedOutSkipped"));
    expect(
      label({ status: "timed_out" }, [{ label: "继续", description: "d", recommended: true }]),
    ).toBe(t("msg.ask.timedOutChose", { label: "继续" }));
  });

  test("keeps calls without a recorded outcome as ordinary tool rows", () => {
    const legacy = askTool({ question: undefined });
    const running = askTool({ question: undefined, result: undefined, status: "running" });
    const messages = [user, legacy, reply];
    expect(projectAskUserToolCards(messages, t)).toBe(messages);
    expect(projectAskUserToolCards([user, running], t)[1]).toBe(running);
  });

  describe("asynchronous questions", () => {
    const asyncTool = (overrides: Partial<ToolMessage> = {}): ToolMessage =>
      askTool({
        id: "call-async",
        toolName: "AskUserQuestionAsync",
        argsLive: {
          header: "检查范围",
          question: "先检查哪一部分？",
          options: [{ label: "速度与流畅度", description: "检查首条回复与滚动。" }],
        },
        result: "Question displayed (requestId: req-async).",
        question: { status: "asked", requestId: "req-async" },
        ...overrides,
      });
    const answerMessage = (text: string): UserMessage => ({
      kind: "user",
      id: "answer-user",
      clientMessageId: "ask-user-req-async",
      steerId: "req-async",
      text,
      createdAt: 300,
    });
    const envelope =
      "Answer to your earlier question:\n先检查哪一部分？\n\nUser answer:\n速度与流畅度";

    test("rebuilds a reloaded question and answer at the later answer message", () => {
      const tool = asyncTool();
      const answer = answerMessage(envelope);
      const messages: Message[] = [user, tool, reply, answer];
      const projected = projectAskUserToolCards(messages, t);
      expect(projected.map((message) => message.id)).toEqual([
        "user",
        "call-async",
        "ask-tool-call-async",
        "reply",
        "answer-user",
      ]);
      expect(projected[2]).toMatchObject({
        requestId: "req-async",
        question: "先检查哪一部分？",
        answer: "速度与流畅度",
        asynchronous: true,
      });
      // The existing answer projection then draws it at the answer, once.
      const answers = projectAskUserAnswers(projected);
      expect(answers.answersByUserId.get("answer-user")).toBe(projected[2] as AskUserMessage);
      expect(answers.hiddenAskIds.has("ask-tool-call-async")).toBe(true);
    });

    test("leaves a live card for the same request in charge", () => {
      const live = question({ requestId: "req-async", answer: "速度与流畅度" });
      const messages: Message[] = [user, asyncTool(), live, answerMessage(envelope)];
      expect(projectAskUserToolCards(messages, t)).toBe(messages);
    });

    test("adds nothing without a matching answer envelope", () => {
      const unanswered: Message[] = [user, asyncTool(), reply];
      expect(projectAskUserToolCards(unanswered, t)).toBe(unanswered);
      const unrelated: Message[] = [user, asyncTool(), answerMessage("速度与流畅度")];
      expect(projectAskUserToolCards(unrelated, t)).toBe(unrelated);
    });
  });

  test("reuses a recorded card while its call is unchanged", () => {
    const tool = askTool();
    const first = projectAskUserToolCards([user, tool], t)[1];
    expect(projectAskUserToolCards([user, tool, reply], t)[1]).toBe(first);
  });
});
