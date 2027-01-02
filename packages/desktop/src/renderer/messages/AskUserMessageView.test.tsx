import { describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { AskUserMessageView, formatRemaining } from "./AskUserMessageView";
import { useQuestionDrafts } from "../app/useQuestionDrafts";
import { approvalIdentity } from "../approvals/approvalRecords";
import type { AskUserMessage } from "../types";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { translate } from "../i18n/translate";

function ask(over: Partial<AskUserMessage> = {}): AskUserMessage {
  return {
    kind: "ask_user",
    id: "q1",
    requestId: "r1",
    question: "工具想读取工作区外路径，是否允许？",
    header: "路径权限",
    multiSelect: false,
    options: [
      { label: "允许本次", description: "仅允许当前这一次" },
      { label: "拒绝", description: "阻止当前文件操作" },
    ],
    ...over,
  };
}

describe("AskUserMessageView missing question", () => {
  test("missing or blank unanswered questions show a diagnostic without answer controls", () => {
    for (const question of [undefined, "", " \n\t "]) {
      for (const asynchronous of [false, true]) {
        for (const options of [undefined, ask().options]) {
          const html = renderToStaticMarkup(
            <AskUserMessageView
              message={ask({ question, asynchronous, options })}
              onAnswer={() => {
                throw new Error("A missing question must not submit an answer");
              }}
            />,
          );
          expect(html).toContain('role="alert"');
          expect(html).toContain("未收到问题内容，暂时无法回答。");
          expect(html).not.toContain("<input");
          expect(html).not.toContain("<button");
          expect(html).not.toContain("允许本次");
        }
      }
    }
  });

  test("a resolved question preserves its recorded answer even when the question is blank", () => {
    const html = renderToStaticMarkup(
      <AskUserMessageView
        message={ask({ question: " ", answer: "问题已取消" })}
        onAnswer={() => {}}
      />,
    );
    expect(html).toContain("问题已取消");
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain("<input");
  });

  test("the diagnostic is available in Chinese and English", () => {
    expect(translate("zh", "msg.ask.questionUnavailable")).toBe("未收到问题内容，暂时无法回答。");
    expect(translate("en", "msg.ask.questionUnavailable")).toBe(
      "The question text is missing, so it cannot be answered yet.",
    );
  });
});

describe("AskUserMessageView optionsOnly", () => {
  test("normal multiple-choice always shows its custom answer field", () => {
    const html = renderToStaticMarkup(<AskUserMessageView message={ask()} onAnswer={() => {}} />);
    expect(html).toContain("输入自定义回答");
    expect(html).toContain("<input");
    expect(html).toContain("允许本次");
  });

  test("optionsOnly hides 其它… — a closed-set permission prompt cannot be free-typed", () => {
    const html = renderToStaticMarkup(
      <AskUserMessageView message={ask({ optionsOnly: true })} onAnswer={() => {}} />,
    );
    expect(html).not.toContain("其它…");
    expect(html).not.toContain("输入自定义回答");
    // The real options are still offered.
    expect(html).toContain("允许本次");
    expect(html).toContain("拒绝");
  });
});

function descendants(node: Element): Element[] {
  return [node, ...Array.from(node.children).flatMap(descendants)];
}

function textOf(node: Node): string {
  if (node.nodeType === 3) return node.nodeValue ?? "";
  const children = Array.from(node.childNodes);
  return children.length ? children.map(textOf).join("") : (node.textContent ?? "");
}

function props(node: Element): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? (node as unknown as Record<string, any>)[key] : {};
}

describe("AskUserMessageView asynchronous questions", () => {
  test("explains answer-later behavior and neither question mode steals focus", () => {
    const html = renderToStaticMarkup(
      <AskUserMessageView
        message={ask({ asynchronous: true, options: undefined })}
        onAnswer={() => {}}
      />,
    );
    expect(html).toContain("可以稍后回答，任务会继续");
    expect(html).toContain("稍后回答");
    expect(html).not.toContain("autofocus");
    const sync = renderToStaticMarkup(
      <AskUserMessageView message={ask({ options: undefined })} onAnswer={() => {}} />,
    );
    expect(sync).not.toContain("autofocus");
    expect(sync).not.toContain("稍后回答");
  });

  test("deferring preserves typed text and selected options without submitting an answer", async () => {
    ensureMiniDom();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const answers: string[] = [];
    const click = async (node: Element) => {
      await act(async () => {
        props(node).onClick({ isPropagationStopped: () => false, stopPropagation() {} });
        await flushMicrotasks();
      });
    };
    const button = (label: string) =>
      descendants(container).find((node) => node.tagName === "BUTTON" && textOf(node) === label)!;
    try {
      await act(async () => {
        root.render(
          <AskUserMessageView
            message={ask({ asynchronous: true, multiSelect: true })}
            onAnswer={(_id, answer) => {
              answers.push(answer);
            }}
          />,
        );
        await flushMicrotasks();
      });
      const options = descendants(container).filter((node) => props(node).role === "checkbox");
      await click(options[0]!);
      await act(async () => {
        const input = descendants(container).find((node) => node.tagName === "INPUT")!;
        props(input).onChange({ target: { value: "只处理文档" } });
      });
      await click(button("稍后回答"));
      expect(descendants(container).some((node) => node.tagName === "INPUT")).toBe(false);
      expect(answers).toEqual([]);
      await click(button("回答问题"));
      const input = descendants(container).find((node) => node.tagName === "INPUT")!;
      expect(props(input).value).toBe("只处理文档");
      await click(button("发送"));
      expect(answers).toEqual(["允许本次, 只处理文档"]);
    } finally {
      await act(async () => root.unmount());
      document.body.removeChild(container);
    }
  });

  test("failed sends retain drafts and allow retry while duplicate submissions are suppressed", async () => {
    ensureMiniDom();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_resolve, no) => {
      reject = no;
    });
    const answers: string[] = [];
    try {
      await act(async () => {
        root.render(
          <AskUserMessageView
            message={ask({ asynchronous: true, options: undefined })}
            onAnswer={(_id, answer) => {
              answers.push(answer);
              return answers.length === 1 ? pending : Promise.resolve();
            }}
          />,
        );
        await flushMicrotasks();
      });
      const input = () => descendants(container).find((node) => node.tagName === "INPUT")!;
      const answerButton = () =>
        descendants(container).find(
          (node) => node.tagName === "BUTTON" && textOf(node) === "发送",
        )!;
      await act(async () => {
        props(input()).onChange({ target: { value: "先检查测试" } });
      });
      await act(async () => {
        props(answerButton()).onClick();
        props(answerButton()).onClick();
        await flushMicrotasks();
      });
      expect(answers).toEqual(["先检查测试"]);
      expect(textOf(container)).toContain("正在提交");
      await act(async () => {
        reject(new Error("Connection interrupted"));
        await flushMicrotasks();
      });
      expect(textOf(container)).toContain("回答提交失败，请重试");
      expect(props(input()).value).toBe("先检查测试");
      expect(props(answerButton()).disabled).toBe(false);
      await act(async () => {
        props(answerButton()).onClick();
        await flushMicrotasks();
      });
      expect(answers).toEqual(["先检查测试", "先检查测试"]);
      expect(textOf(container)).not.toContain("回答提交失败");
    } finally {
      await act(async () => root.unmount());
      document.body.removeChild(container);
    }
  });
});

describe("AskUserMessageView explicit answer", () => {
  test("selecting an option waits for Send and custom text replaces a single selection", async () => {
    ensureMiniDom();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const answers: string[] = [];
    const input = () => descendants(container).find((node) => node.tagName === "INPUT")!;
    const choice = () =>
      descendants(container).find((node) => props(node)["aria-pressed"] !== undefined)!;
    const send = () =>
      descendants(container).find((node) => props(node)["aria-label"] === "发送回答")!;
    const click = async (node: Element) =>
      act(async () => {
        props(node).onClick();
        await flushMicrotasks();
      });
    try {
      await act(async () =>
        root.render(
          <AskUserMessageView
            message={ask()}
            onAnswer={(_id, answer) => {
              answers.push(answer);
            }}
          />,
        ),
      );
      expect(props(send()).disabled).toBe(true);
      const field = input();
      await click(choice());
      expect(props(choice())["aria-pressed"]).toBe(true);
      expect(input()).toBe(field);
      expect(answers).toEqual([]);
      expect(props(send()).disabled).toBe(false);
      await click(send());
      expect(answers).toEqual(["允许本次"]);
      await act(async () => props(input()).onChange({ target: { value: "先只检查文档" } }));
      expect(props(choice())["aria-pressed"]).toBe(false);
      await click(send());
      expect(answers).toEqual(["允许本次", "先只检查文档"]);
      await click(choice());
      expect(props(input()).value).toBe("");
      expect(props(choice())["aria-pressed"]).toBe(true);
    } finally {
      await act(async () => root.unmount());
      document.body.removeChild(container);
    }
  });

  test("a live answer survives a feed refresh, stays in its bucket and clears on resolution", async () => {
    ensureMiniDom();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const message = ask({ engineSessionId: "worker", options: undefined });
    const pending = {
      key: approvalIdentity("worker", message.requestId),
      sessionId: "worker",
      requestId: message.requestId,
      bucket: "team::worker",
      question: message.question,
    };
    function Dock({ live, bucket }: { live: boolean; bucket?: string }) {
      const drafts = useQuestionDrafts(live ? [pending] : []);
      return bucket ? (
        <AskUserMessageView
          key={bucket}
          message={message}
          {...drafts(bucket, message)}
          onAnswer={() => {}}
        />
      ) : null;
    }
    const show = (live: boolean, bucket?: string) =>
      act(async () => root.render(<Dock live={live} bucket={bucket} />));
    const input = () => descendants(container).find((node) => node.tagName === "INPUT")!;
    try {
      await show(true, pending.bucket);
      await act(async () => props(input()).onChange({ target: { value: "只给本次提问" } }));
      await show(true);
      await show(true, "elsewhere::worker");
      expect(props(input()).value).toBe("");
      await show(true, pending.bucket);
      expect(props(input()).value).toBe("只给本次提问");
      await show(false);
      await show(true, pending.bucket);
      expect(props(input()).value).toBe("");
    } finally {
      await act(async () => root.unmount());
      document.body.removeChild(container);
    }
  });

  test("same-request updates preserve the input node and draft, while a new request resets them", async () => {
    ensureMiniDom();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const input = () => descendants(container).find((node) => node.tagName === "INPUT")!;
    const render = (requestId: string, question: string, engineSessionId = "lead") =>
      act(async () =>
        root.render(
          <AskUserMessageView
            message={ask({ requestId, question, engineSessionId })}
            onAnswer={() => {}}
          />,
        ),
      );
    try {
      await render("first", "第一个问题");
      const field = input();
      await act(async () => props(field).onChange({ target: { value: "尚未提交的回答" } }));
      await render("first", "第一个问题的更新");
      expect(input()).toBe(field);
      expect(props(input()).value).toBe("尚未提交的回答");
      await render("second", "第二个问题");
      expect(input()).not.toBe(field);
      expect(props(input()).value).toBe("");
      await act(async () => props(input()).onChange({ target: { value: "只给团长" } }));
      await render("second", "第二个问题", "worker");
      expect(props(input()).value).toBe("");
    } finally {
      await act(async () => root.unmount());
      document.body.removeChild(container);
    }
  });
});

describe("AskUserMessageView layout", () => {
  // The ask card sits in the same column as every other message view. Those
  // wrap in px-4 and size relatively; a fixed pixel width made this card both
  // narrower than the tool card above it and flush against the viewport edge.
  test("sizes with the message column instead of a fixed pixel width", () => {
    const html = renderToStaticMarkup(<AskUserMessageView message={ask()} onAnswer={() => {}} />);
    expect(html).not.toContain("max-w-[720px]");
    expect(html).toContain("px-4");
  });

  test("answered echo card matches the same column geometry", () => {
    const html = renderToStaticMarkup(
      <AskUserMessageView message={ask({ answer: "允许本次" })} onAnswer={() => {}} />,
    );
    expect(html).not.toContain("max-w-[720px]");
    expect(html).toContain("px-4");
  });

  // Long unbroken option text must wrap rather than force the card wider than
  // its column, which is what pushed content past the left viewport edge.
  test("constrains long option text with min-w-0", () => {
    const html = renderToStaticMarkup(<AskUserMessageView message={ask()} onAnswer={() => {}} />);
    expect(html).toContain("min-w-0");
  });
});

describe("AskUserMessageView auto-continue countdown", () => {
  test("formats remaining time as m:ss and never reads 0:00 early", () => {
    expect(formatRemaining(120_000)).toBe("2:00");
    expect(formatRemaining(61_500)).toBe("1:02");
    expect(formatRemaining(59_001)).toBe("1:00");
    expect(formatRemaining(400)).toBe("0:01");
    expect(formatRemaining(-5)).toBe("0:00");
  });

  test("shows the countdown and keep-waiting control only for a keep-waitable deadline", () => {
    const keepWaitable = ask({ keepWaitable: true, expiresAt: Date.now() + 90_000 });
    const html = renderToStaticMarkup(
      <AskUserMessageView
        message={keepWaitable}
        onAnswer={() => {}}
        onKeepWaiting={async () => {}}
      />,
    );
    expect(html).toContain("后未回答将自动继续");
    expect(html).toContain("一直等");
    expect(html).toContain('role="timer"');
    expect(html).not.toContain("text-status-err");

    const closing = renderToStaticMarkup(
      <AskUserMessageView
        message={ask({ keepWaitable: true, expiresAt: Date.now() + 30_000 })}
        onAnswer={() => {}}
        onKeepWaiting={async () => {}}
      />,
    );
    expect(closing).toContain("text-status-warn");

    // Waiting indefinitely, unsupported host, or a plain permission prompt: no clock.
    for (const html of [
      renderToStaticMarkup(
        <AskUserMessageView
          message={ask({ keepWaitable: false })}
          onAnswer={() => {}}
          onKeepWaiting={async () => {}}
        />,
      ),
      renderToStaticMarkup(<AskUserMessageView message={keepWaitable} onAnswer={() => {}} />),
      renderToStaticMarkup(
        <AskUserMessageView
          message={ask({ expiresAt: Date.now() + 90_000 })}
          onAnswer={() => {}}
          onKeepWaiting={async () => {}}
        />,
      ),
    ]) {
      expect(html).not.toContain("一直等");
      expect(html).not.toContain('role="timer"');
    }
  });

  test("a quick answer waits for the same prompt's extension without duplicating the decision", async () => {
    ensureMiniDom();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const answers: string[] = [];
    try {
      await act(async () => {
        root.render(
          <AskUserMessageView
            message={ask({ options: undefined, keepWaitable: true, expiresAt: Date.now() + 90000 })}
            onAnswer={(_id, answer) => {
              answers.push(answer);
            }}
            onKeepWaiting={() => pending}
          />,
        );
        await flushMicrotasks();
      });
      const input = descendants(container).find((node) => node.tagName === "INPUT")!;
      await act(async () => {
        props(input).onChange({ target: { value: "只测重试" } });
        await flushMicrotasks();
      });
      const send = descendants(container).find(
        (node) => node.tagName === "BUTTON" && textOf(node) === "发送",
      )!;
      await act(async () => {
        props(send).onClick({});
        props(send).onClick({});
        await flushMicrotasks();
      });
      expect(answers).toEqual([]);
      await act(async () => {
        finish();
        await flushMicrotasks();
      });
      expect(answers).toEqual(["只测重试"]);
    } finally {
      await act(async () => root.unmount());
      document.body.removeChild(container);
    }
  });

  test("keep waiting fires once from the button or from starting to type", async () => {
    ensureMiniDom();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const kept: string[] = [];
    let fail = true;
    const onKeepWaiting = async (message: AskUserMessage) => {
      kept.push(message.requestId);
      if (fail) throw new Error("worker offline");
    };
    const button = (label: string) =>
      descendants(container).find((node) => node.tagName === "BUTTON" && textOf(node) === label)!;
    const click = async (node: Element) => {
      await act(async () => {
        props(node).onClick({ isPropagationStopped: () => false, stopPropagation() {} });
        await flushMicrotasks();
      });
    };
    try {
      await act(async () => {
        root.render(
          <AskUserMessageView
            message={ask({
              options: undefined,
              keepWaitable: true,
              expiresAt: Date.now() + 90_000,
            })}
            onAnswer={() => {}}
            onKeepWaiting={onKeepWaiting}
          />,
        );
        await flushMicrotasks();
      });
      await click(button("一直等"));
      expect(kept).toEqual(["r1"]);
      expect(textOf(container)).toContain("没能改为一直等待，请重试。");

      // A failed request can be retried by engaging with the card again.
      fail = false;
      const input = descendants(container).find((node) => node.tagName === "INPUT")!;
      await act(async () => {
        props(input).onChange({ target: { value: "对" } });
        await flushMicrotasks();
      });
      await act(async () => {
        props(input).onChange({ target: { value: "对照" } });
        await flushMicrotasks();
      });
      expect(kept).toEqual(["r1", "r1"]);
      expect(textOf(container)).not.toContain("没能改为一直等待");
    } finally {
      await act(async () => root.unmount());
      document.body.removeChild(container);
    }
  });
});

describe("AskUserMessageView skip", () => {
  test("offers Skip only on skippable model questions", () => {
    const skippable = renderToStaticMarkup(
      <AskUserMessageView message={ask({ skippable: true })} onAnswer={() => {}} />,
    );
    expect(skippable).toContain("跳过");
    const permission = renderToStaticMarkup(
      <AskUserMessageView message={ask({ optionsOnly: true })} onAnswer={() => {}} />,
    );
    expect(permission).not.toContain("跳过");
  });

  test("Skip declines without an answer and can sit beside keep-waiting", async () => {
    ensureMiniDom();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const calls: unknown[][] = [];
    try {
      await act(async () => {
        root.render(
          <AskUserMessageView
            message={ask({ skippable: true, keepWaitable: true, expiresAt: Date.now() + 90_000 })}
            onAnswer={(...args) => {
              calls.push(args);
            }}
            onKeepWaiting={async () => {}}
          />,
        );
        await flushMicrotasks();
      });
      const labels = descendants(container)
        .filter((node) => node.tagName === "BUTTON")
        .map(textOf);
      expect(labels).toContain("一直等");
      const skip = descendants(container).find(
        (node) => node.tagName === "BUTTON" && textOf(node) === "跳过",
      )!;
      await act(async () => {
        props(skip).onClick({ isPropagationStopped: () => false, stopPropagation() {} });
        await flushMicrotasks();
      });
      expect(calls).toEqual([["r1", "已跳过", true]]);
    } finally {
      await act(async () => root.unmount());
      document.body.removeChild(container);
    }
  });
});

describe("AskUserMessageView timeout default", () => {
  const deadline = () => ({ skippable: true, keepWaitable: true, expiresAt: Date.now() + 90_000 });
  test("announces the recommended option it will pick and badges it", () => {
    const html = renderToStaticMarkup(
      <AskUserMessageView
        message={ask({
          ...deadline(),
          options: [
            { label: "工作台画布", description: "canvas" },
            { label: "对照审阅页", description: "review", recommended: true },
          ],
        })}
        onAnswer={() => {}}
        onKeepWaiting={async () => {}}
      />,
    );
    expect(html).toContain("后未回答将自动选择「对照审阅页」");
    expect(html.split("推荐")).toHaveLength(2);
  });

  test("announces a skip when nothing is recommended", () => {
    const html = renderToStaticMarkup(
      <AskUserMessageView
        message={ask({ ...deadline() })}
        onAnswer={() => {}}
        onKeepWaiting={async () => {}}
      />,
    );
    expect(html).toContain("后未回答将自动跳过");
    expect(html).not.toContain("推荐");
  });
});

describe("AskUserMessageView deadline", () => {
  test("an open question shows how long it can still be answered", () => {
    const html = renderToStaticMarkup(
      <AskUserMessageView message={ask({ expiresAt: Date.now() + 125_000 })} onAnswer={() => {}} />,
    );
    expect(html).toMatch(/2:0\d 后未回答将自动跳过/);
    // The empty send action is disabled; choices remain available before expiry.
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(
      buttons.some(
        (button) => button.includes('aria-pressed="false"') && !button.includes('disabled=""'),
      ),
    ).toBe(true);
  });

  test("questions without a deadline and answered questions show no countdown", () => {
    for (const message of [ask(), ask({ expiresAt: Date.now() + 60_000, answer: "允许本次" })]) {
      const html = renderToStaticMarkup(
        <AskUserMessageView message={message} onAnswer={() => {}} />,
      );
      expect(html).not.toContain("后未回答将自动跳过");
      expect(html).not.toContain("已超时");
    }
  });

  test("a passed deadline locks every control before the host retires the card", () => {
    const html = renderToStaticMarkup(
      <AskUserMessageView message={ask({ expiresAt: Date.now() - 1 })} onAnswer={() => {}} />,
    );
    expect(html).toContain("已超时，不能再回答");
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) expect(button).toMatch(/\sdisabled=""/);
  });

  test("an open card locks itself when the deadline passes and ignores late clicks", async () => {
    ensureMiniDom();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const answers: string[] = [];
    const option = () =>
      descendants(container).find(
        (node) => node.tagName === "BUTTON" && textOf(node).startsWith("允许本次"),
      )!;
    try {
      await act(async () => {
        root.render(
          <AskUserMessageView
            message={ask({ expiresAt: Date.now() + 200 })}
            onAnswer={(_id, answer) => {
              answers.push(answer);
            }}
          />,
        );
        await flushMicrotasks();
      });
      expect(props(option()).disabled).toBeFalsy();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
      });
      expect(props(option()).disabled).toBe(true);
      expect(textOf(container)).toContain("已超时，不能再回答");
      await act(async () => {
        props(option()).onClick({ isPropagationStopped: () => false, stopPropagation() {} });
        await flushMicrotasks();
      });
      expect(answers).toEqual([]);
    } finally {
      await act(async () => root.unmount());
      document.body.removeChild(container);
    }
  });

  test("the deadline copy is available in Chinese and English", () => {
    expect(translate("zh", "msg.ask.expiresIn", { time: "1:05" })).toBe("1:05 后未回答将自动跳过");
    expect(translate("en", "msg.ask.expiresIn", { time: "1:05" })).toBe(
      "Skipped automatically in 1:05 if unanswered",
    );
    expect(translate("en", "msg.ask.expired")).toBe(
      "Timed out — this question can no longer be answered",
    );
  });
});

describe("AskUserMessageView single countdown", () => {
  test("a keep-waitable model question shows one countdown, not the generic deadline too", () => {
    const html = renderToStaticMarkup(
      <AskUserMessageView
        message={ask({ skippable: true, keepWaitable: true, expiresAt: Date.now() + 90_000 })}
        onAnswer={() => {}}
        onKeepWaiting={async () => {}}
      />,
    );
    expect(html.split("后未回答将自动跳过")).toHaveLength(2);
    expect(html).toContain('role="timer"');
  });
});
