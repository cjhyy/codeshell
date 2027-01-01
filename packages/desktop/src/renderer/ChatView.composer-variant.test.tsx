import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BotChatContext } from "./digital-humans/botChatContext";

// AppQuickChat.test.tsx installs a module mock for its integration harness.
// The query suffix keeps this focused render test on the real component even
// when Bun schedules both files in one worker.
// @ts-expect-error Bun supports query-suffixed TypeScript module imports.
const { ChatView } = await import("./ChatView.tsx?composer-variant-render-test");

function renderComposer(
  variant: "main" | "quickChat" | "pet",
  permissionMode = "plan",
  messages: unknown[] = [],
  feedProps: Record<string, unknown> = {},
  bot = false,
) {
  const chat = (
    <ChatView
      variant={variant}
      messages={messages as never}
      onSend={() => undefined}
      onStop={() => undefined}
      busy={false}
      activeProjectId={null}
      permissionMode={permissionMode}
      onPermissionChange={() => undefined}
      goalEnabled={false}
      onGoalToggle={() => undefined}
      modelOptions={[
        {
          key: `${variant}-model`,
          label: variant === "main" ? "Main Model" : "Side Model",
          provider: "test",
          maxContextTokens: 100_000,
          supportsVision: true,
        },
      ]}
      activeModelKey={`${variant}-model`}
      onModelChange={() => undefined}
      contextTokens={1_000}
      contextMax={100_000}
      projects={[]}
      onSelectProject={() => undefined}
      onAddProject={() => undefined}
      configurationTarget={{ noRepo: true }}
      configurationAvailable={false}
      conversationRoot={null}
      conversationRootId={null}
      draft=""
      onDraftChange={() => undefined}
      attachments={[]}
      onAttachmentsChange={() => undefined}
      {...feedProps}
    />
  );
  return renderToStaticMarkup(
    bot ? (
      <BotChatContext.Provider value={{ id: "web", label: "前端", sessionId: "direct" }}>
        {chat}
      </BotChatContext.Provider>
    ) : (
      chat
    ),
  );
}

describe("ChatView composer variants", () => {
  test("previews only supported inline images and keeps other chips removable", () => {
    const image = {
      name: "ready.png",
      mime: "image/png",
      size: 3,
      id: "ok",
      dataUrl: "data:image/png;base64,AAAA",
    };
    const other = {
      ...image,
      name: "other.png",
      id: "other",
      dataUrl: "https://example.invalid/other.png",
    };
    const html = renderComposer("main", "default", [], { attachments: [other, image] });
    expect(html).toContain(image.dataUrl);
    expect(html).toContain(other.name);
    expect(html).not.toContain(other.dataUrl);
  });

  test("keeps goal and context usage in the main composer", () => {
    const html = renderComposer("main", "default");

    expect(html).toContain(">Goal<");
    expect(html).toContain(">1%<");
    expect(html).toContain('data-composer-control="context-usage"');
    expect(html).toContain("当前模型：Main Model");
    expect(html).toContain('aria-label="语音输入"');
    expect(html).toContain('data-theme-surface="chat"');
    expect(html).toContain('data-theme-surface="composer"');
  });

  for (const permission of ["plan", "bypass"]) {
    test("quick chat inherits settings and keeps voice and attachments with " + permission, () => {
      const html = renderComposer("quickChat", permission);
      expect(html).not.toContain("当前模型：");
      expect(html).not.toContain("当前对话权限：");
      expect(html).toContain('aria-label="语音输入"');
      expect(html).toContain('aria-label="添加本地文件"');
      expect(html).not.toContain(">Goal<");
      expect(html).not.toContain('data-composer-control="context-usage"');
      expect(html).not.toContain("data-theme-surface");
    });
  }

  test("keeps the shared chat language while hiding pet-unsafe affordances", () => {
    const html = renderComposer("pet", "bypass");

    expect(html).toContain('data-chat-variant="pet"');
    expect(html).toContain("当前模型：Side Model");
    expect(html).toContain('aria-label="语音输入"');
    expect(html).not.toContain("完全访问权限");
    expect(html).not.toContain('aria-label="添加本地文件"');
    expect(html).not.toContain(">Goal<");
    expect(html).not.toContain('data-composer-control="context-usage"');
  });
});

describe("Bot composer", () => {
  const renderBot = (props: Record<string, unknown> = {}) =>
    renderComposer("main", "default", [], props, true);

  test("keeps just attachment, voice and Send on the idle bar, before and after first send", () => {
    for (const props of [{}, { engineSessionId: "direct", sessionFeed: () => <section /> }]) {
      const html = renderBot(props);
      expect(html).toContain('data-bot-composer="direct"');
      expect(html).toContain('placeholder="输入消息"');
      expect(html).toContain('aria-label="添加本地文件"');
      expect(html).toContain('aria-label="语音输入"');
      expect(html).toContain('aria-label="发送"');
      expect(html).not.toContain("当前模型：");
      expect(html).not.toContain("当前对话权限：");
      expect(html).not.toContain(">Goal<");
      expect(html).not.toContain('data-composer-control="context-usage"');
      expect(html).not.toContain("data-team-choose");
      expect(html.match(/<button\b/g)).toHaveLength(3);
    }
  });

  test("keeps pending decisions visible, and never exposes a hidden goal or model blocker", () => {
    const goal = renderBot({ goalEnabled: true, onShowSessionMode: () => {} });
    expect(goal).toContain("下一条消息将作为目标执行");
    expect(goal).toContain("切换到 Session");
    const error = renderBot({
      draft: "继续",
      sessionModelError: "找不到模型",
      onShowSessionMode: () => {},
    });
    expect(error).toContain("找不到模型");
    expect(error).toContain("切换到 Session");
    expect(error).toMatch(/<button[^>]*disabled[^>]*aria-label="发送"/);
    expect(
      renderBot({
        pendingApproval: {
          sessionId: "direct",
          requestId: "pending",
          request: { toolName: "Bash", args: { command: "make all" }, description: "" },
        },
        onApprovalDecide: () => {},
      }),
    ).toContain("make all");
  });

  test("offers Stop while busy and allows queued follow-ups only where supported", () => {
    const running = { busy: true, draft: "下一条", onForceSend: () => {} };
    const unavailable = renderBot(running);
    expect(unavailable).toContain('aria-label="停止"');
    expect(unavailable).not.toContain("cs-bot-send");
    const queued = renderBot({ ...running, onQueueInput: () => {} });
    expect(queued).toContain('aria-label="加入发送队列"');
    expect(queued).toContain('aria-label="停止"');
    expect(queued).not.toContain('aria-label="引导"');
    const session = renderComposer("main", "default", [], running);
    expect(session).toContain('aria-label="引导"');
    expect(session).not.toContain("data-bot-composer");
  });
});

describe("ChatView 的共享会话视图", () => {
  test("分页内容只在客户端视图中渲染一次", () => {
    const html = renderComposer("main", "default", [], {
      sessionFeed: () => <section data-page="older">Recent turn</section>,
    });
    expect(html.split("Recent turn")).toHaveLength(2);
    expect(html).toContain('data-mode="active"');
  });
  test("加载及失败视图保留会话位置，不闪现欢迎页", () => {
    for (const phase of ["loading", "failed"]) {
      const html = renderComposer("main", "default", [], {
        sessionFeed: () => <section data-phase={phase} />,
        welcomeNode: <p>Welcome</p>,
      });
      expect(html).toContain('data-mode="active"');
      expect(html).toContain('data-phase="' + phase + '"');
      expect(html).not.toContain("Welcome");
    }
  });
  test("缺少会话视图时只显示草稿，不回放旧消息", () => {
    const html = renderComposer(
      "main",
      "default",
      [{ kind: "user", id: "old", text: "obsolete history" }],
      { welcomeNode: <p>Welcome</p> },
    );
    expect(html).toContain('data-mode="new"');
    expect(html).not.toContain("obsolete history");
    expect(html).toContain("Welcome");
  });
});

describe("ChatView approval card", () => {
  test("is shown once, in the conversation or above the composer when none is open", () => {
    const approval = {
      pendingApproval: {
        sessionId: "panel-task-1",
        requestId: "r1",
        request: { toolName: "Bash", args: { command: "make all" }, description: "" },
      },
      onApprovalDecide: () => undefined,
    };
    // The card names the command and lists its full arguments.
    const card = 'aria-label="原始参数"';
    const open = renderComposer("main", "default", [], {
      ...approval,
      sessionFeed: (_epoch: number, trailing: React.ReactNode) => <section>{trailing}</section>,
    });
    expect(open.split(card)).toHaveLength(2);
    expect(open).not.toContain("cs-chat-sticky");
    const empty = renderComposer("main", "default", [], approval);
    expect(empty.split(card)).toHaveLength(2);
    expect(empty.indexOf("cs-chat-sticky")).toBeLessThan(empty.indexOf("make all"));
    expect(empty.indexOf("make all")).toBeLessThan(empty.indexOf("cs-chat-composer-wrap"));
  });
});

describe("ChatView embedded question region", () => {
  // Questions share the composer's centered column and stable container.
  const pendingAsk = {
    kind: "ask_user",
    id: "q1",
    requestId: "r1",
    question: "继续吗？",
    multiSelect: false,
    options: [{ label: "继续", description: "继续执行" }],
  };

  test("embeds the pending question inside the composer column", () => {
    const html = renderComposer("main", "default", [pendingAsk]);
    expect(html).toContain("继续吗？");
    expect(html).toContain("cs-chat-question-dock");
    expect(html.indexOf("cs-chat-composer-wrap")).toBeLessThan(
      html.indexOf("cs-chat-question-dock"),
    );
    expect(html).not.toContain("cs-chat-sticky");
  });

  // An answer-later question emitted mid-run used to render only inline, where
  // the turn's collapsed process card swallowed it. It now pins like any other.
  test("pins an unanswered asynchronous question above the composer", () => {
    const html = renderComposer("main", "default", [{ ...pendingAsk, asynchronous: true }]);
    expect(html).toContain("cs-chat-question-dock");
    expect(html.indexOf("cs-chat-question-dock")).toBeLessThan(html.indexOf("继续吗？"));
    expect(html).toContain("稍后回答");
    expect(html.split("继续吗？")).toHaveLength(2);
  });

  test("pins the blocking question first, then answer-later questions", () => {
    const html = renderComposer("main", "default", [
      { ...pendingAsk, id: "a1", requestId: "ra1", question: "稍后也行？", asynchronous: true },
      pendingAsk,
    ]);
    const sticky = html.slice(html.indexOf("cs-chat-question-dock"));
    expect(sticky.indexOf("继续吗？")).toBeGreaterThan(-1);
    expect(sticky.indexOf("继续吗？")).toBeLessThan(sticky.indexOf("稍后也行？"));
  });

  test("keeps an answered question in the stream, not the sticky area", () => {
    const html = renderComposer("main", "default", [{ ...pendingAsk, answer: "继续" }]);
    expect(html).not.toContain("cs-chat-question-dock");
  });
});

describe("ChatView queued follow-ups", () => {
  test("keeps the real composer editable while a compaction status and queue action are visible", () => {
    const html = renderComposer("main", "default", [{ kind: "user", id: "u1", text: "hello" }], {
      compacting: true,
      onQueueInput: () => undefined,
    });
    expect(html.match(/<textarea\b[^>]*>/)?.[0]).toBeDefined();
    expect(html.match(/<textarea\b[^>]*>/)![0]).not.toMatch(/\sdisabled(?:=|\s|>)/);
    expect(html).toContain('role="status"');
    expect(html).toContain("正在压缩上下文");
    expect(html).toContain('aria-label="加入发送队列"');
  });

  const queued = (items: unknown[], busy = true) =>
    renderComposer("main", "default", [{ kind: "user", id: "u1", text: "Running turn" }], {
      busy,
      queuedInputCount: items.length,
      queuedInputItems: items,
      onRemoveQueuedInput: () => undefined,
      onGuideQueuedInput: () => undefined,
      onResendQueuedInput: () => undefined,
    });

  test("shows saved attachments of a queued item next to its text", () => {
    const html = queued([
      {
        text: "为什么新项目会有这个问题",
        attachments: [
          {
            kind: "image",
            absPath: "/repo/.code-shell/attachments/s1/shot.png",
            originalName: "截屏.png",
          },
          { kind: "file", absPath: "/repo/docs/report.pdf", size: 2048 },
        ],
      },
    ]);
    expect(html).toContain("为什么新项目会有这个问题");
    expect(html).toContain("data-queued-attachments");
    expect(html).toContain("截屏.png");
    expect(html).toContain("report.pdf");
    expect(html).toContain("附件将在本轮结束后随这条一起发送");
    expect(html).toContain('aria-label="删除第 1 条后续变更"');
  });

  test("shows an image once when it is both inline in the text and saved", () => {
    const html = queued([
      {
        text: '想这样可以切换就好了\n\n<codeshell-image name="截屏.png" mime="image/png">\ndata:image/png;base64,AAAA\n</codeshell-image>',
        attachments: [
          {
            kind: "image",
            absPath: "/repo/.code-shell/attachments/s1/abc-截屏.png",
            originalName: "截屏.png",
          },
          { kind: "image", absPath: "/repo/assets/other.png", originalName: "other.png" },
          { kind: "file", absPath: "/repo/docs/report.pdf", size: 2048 },
        ],
      },
    ]);
    expect(html.split(">截屏.png</span>").length - 1).toBe(1);
    expect(html).toContain("data:image/png;base64,AAAA");
    expect(html).toContain("other.png");
    expect(html).toContain("report.pdf");
  });

  test("keeps text-only and legacy string items free of attachment rows", () => {
    const html = queued(["legacy text", { text: "plain follow-up" }]);
    expect(html).toContain("legacy text");
    expect(html).toContain("plain follow-up");
    expect(html).not.toContain("data-queued-attachments");
    expect(html).toContain("全部引导");
  });

  test("marks an unconfirmed item and leaves resending to the user", () => {
    const html = queued([{ text: "lost reply", unconfirmed: true }, { text: "normal" }]);
    expect(html.split("data-queued-unconfirmed").length - 1).toBe(1);
    expect(html).toContain("未确认是否送达");
    expect(html.split(">重新发送<").length - 1).toBe(1);
  });

  test("drops the deferred hint once the turn is idle", () => {
    const html = queued(
      [{ text: "", attachments: [{ kind: "file", absPath: "/repo/a.txt" }] }],
      false,
    );
    expect(html).toContain("a.txt");
    expect(html).not.toContain("附件将在本轮结束后随这条一起发送");
    expect(html).not.toContain("全部引导");
  });
});
