import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Render the real wrapper. AppQuickChat.test may replace its ChatView child in
// a shared Bun worker, so assertions intentionally use the stable variant and
// control markers implemented by both the real child and that harness mock.
// @ts-expect-error Bun supports query-suffixed TypeScript module imports.
const { QuickChatPanel } = await import("./QuickChatPanel.tsx?lifecycle-integration-test");
// @ts-expect-error Bun supports query-suffixed TypeScript module imports.
const { ChatView: RealChatView } = await import("../ChatView.tsx?quick-panel-real-child-test");

function render(status: "ready" | "creating" | "error" = "ready") {
  return renderToStaticMarkup(
    <QuickChatPanel
      chatComponent={RealChatView}
      sessionId="qchat-wrapper-test"
      messages={[]}
      busy={false}
      creationStatus={status}
      sourceTitle="Owner"
      cwd="/tmp/project"
      draft=""
      attachments={[]}
      onDraftChange={() => undefined}
      onAttachmentsChange={() => undefined}
      onSend={() => undefined}
      onStop={() => undefined}
      onRetry={() => undefined}
    />,
  );
}

describe("QuickChatPanel real composer integration", () => {
  test("wires the quickChat variant through the real wrapper", () => {
    const html = render();

    expect(html).toContain('data-chat-variant="quickChat"');
    expect(html).not.toContain('data-composer-control="goal"');
    expect(html).not.toContain('data-composer-control="context-usage"');
  });

  test("uses the parent settings with no per-panel overrides", () => {
    const html = render();
    expect(html).toContain("Owner");
    expect(html).toContain("沿用主会话的工作区、模型和权限");
    expect(html).not.toContain("当前对话权限：");
    expect(html).not.toContain("当前模型：");
  });

  test("errors offer retry without a blank fallback", () => {
    expect(render("error")).toContain("重试");
    for (const phase of ["error", "creating"] as const) {
      expect(render(phase)).not.toContain("空白快聊");
      expect(render(phase)).not.toContain("textarea");
    }
  });
});
