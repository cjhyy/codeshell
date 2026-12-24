import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildPetMessageWithPathAttachments,
  MAX_PET_PATH_ATTACHMENTS,
  normalizePetPathAttachments,
  PetChatMarkdown,
  petChatSourceLabel,
  PetDeliveryStatusTip,
  PetDelegationCard,
  petDelegationDisplayState,
} from "./PetChatHost";
import type { TFunction } from "../i18n";

describe("PetChatHost", () => {
  test("keeps dropped PDFs as bounded absolute path references", () => {
    const paths = normalizePetPathAttachments([
      "/Users/maki/Documents/spec.pdf",
      "/Users/maki/Documents/spec.pdf",
      "relative/spec.pdf",
      "C:\\Users\\maki\\report.pdf",
      "bad\npath.pdf",
      ...Array.from({ length: 20 }, (_, index) => `/tmp/file-${index}.pdf`),
    ]);

    expect(paths).toEqual([
      "/Users/maki/Documents/spec.pdf",
      "C:\\Users\\maki\\report.pdf",
      ...Array.from(
        { length: MAX_PET_PATH_ATTACHMENTS - 2 },
        (_, index) => `/tmp/file-${index}.pdf`,
      ),
    ]);
  });

  test("allows a file-only Mimi turn and preserves paths exactly", () => {
    expect(
      buildPetMessageWithPathAttachments(
        "",
        ["/Users/maki/My PDFs/quarterly report.pdf"],
        "本地文件路径（由你拖入）",
      ),
    ).toBe('本地文件路径（由你拖入）:\n- "/Users/maki/My PDFs/quarterly report.pdf"');
  });

  test("renders Mimi assistant content as sanitized GFM markdown", () => {
    const html = renderToStaticMarkup(
      React.createElement(PetChatMarkdown, {
        text: "## 结论\n\n- 已修复 **Markdown**\n- 调用 `render()`\n\n<script>alert(1)</script>",
      }),
    );

    expect(html).toContain("结论</h2>");
    expect(html).toContain("<li>已修复 <strong>Markdown</strong></li>");
    expect(html).toContain("<code>render()</code>");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("**Markdown**");
  });

  test("lets chat history shrink while the composer remains reachable", () => {
    const source = readFileSync(join(import.meta.dir, "PetChatHost.tsx"), "utf8");
    expect(source).toContain("min-h-0 w-full flex-col overflow-hidden");
    expect(source).not.toContain("min-h-[520px]");
    expect(source).toContain("pathForRendererFile(file)");
    expect(source).toContain('data-pet-path-attachments="true"');
  });

  test("loads older Mimi rows near the top without losing the scroll anchor", () => {
    const source = readFileSync(join(import.meta.dir, "PetChatHost.tsx"), "utf8");
    expect(source).toContain('data-pet-chat-history-page="true"');
    expect(source).toContain("scroller.scrollTop <= 72");
    expect(source).toContain("scroller.scrollHeight - pending.scrollHeight");
    expect(source).toContain("loadOlderChat()");
  });

  test("names where an owner message came from, but not this desktop", () => {
    const t = ((key: string) => (key === "pet.chat.sourcePhone" ? "手机" : key)) as TFunction;
    expect(petChatSourceLabel("desktop", t)).toBeUndefined();
    expect(petChatSourceLabel("phone", t)).toBe("手机");
    expect(petChatSourceLabel("wechat", t)).toBe("个人微信");
    expect(petChatSourceLabel("someday-channel", t)).toBe("someday-channel");
  });
});

describe("PetDeliveryStatusTip", () => {
  const html = (delivery: Parameters<typeof PetDeliveryStatusTip>[0]["delivery"]) =>
    renderToStaticMarkup(React.createElement(PetDeliveryStatusTip, { delivery }));

  test("says where her message went, or why it did not", () => {
    expect(html({ channel: "wechat", state: "sent" })).toContain("已发送到个人微信");
    expect(html({ channel: "wechat", state: "sending" })).toContain("正在发到个人微信");
    const waiting = html({
      channel: "wechat",
      state: "waiting",
      reason: "stale_context",
      detail: "ret=-14",
    });
    expect(waiting).toContain("会话已过期");
    expect(waiting).toContain("原样补发");
    expect(waiting).toContain('title="ret=-14"');
    expect(html({ channel: "wechat", state: "failed", reason: "rate_limited" })).toContain(
      "没能发到个人微信（发送太频繁）",
    );
    expect(html({ channel: "wechat", state: "failed" })).toContain("原因不明");
  });

  test("a send the outbox could not confirm is not called a failure", () => {
    const unconfirmed = html({ channel: "wechat", state: "failed", reason: "unconfirmed" });
    expect(unconfirmed).toContain("可能已发到个人微信，但没能确认送达");
    expect(unconfirmed).not.toContain("没能发到");
    expect(unconfirmed).toContain("text-status-warn");
  });

  test("a message Mimi did not send says why, not that someone recalled it", () => {
    const withdrawn = (detail?: string) =>
      html({ channel: "wechat", state: "failed", reason: "revoked", detail });
    expect(withdrawn("superseded")).toContain("没有发到个人微信（这个会话已有更新的通知）");
    expect(withdrawn("viewed")).toContain("你已经在电脑上看过");
    expect(withdrawn("something-new")).toContain("没有发到个人微信（已取消发送）");
    expect(withdrawn()).toContain("已取消发送");
    expect(withdrawn("superseded")).not.toContain("撤回");
  });

  test("a resent message says when it finally went out", () => {
    const sentAt = new Date(2026, 11, 11, 9, 5).getTime();
    expect(html({ channel: "wechat", state: "sent", sentAt })).toContain(
      "已补发到个人微信 · 09:05",
    );
  });
});

describe("PetDelegationCard", () => {
  test("shows dispatch proof, live status, and a clickable Session affordance", () => {
    const html = renderToStaticMarkup(
      React.createElement(PetDelegationCard, {
        delegation: {
          clientMessageId: "pet-turn-1",
          task: "继续下载 mimi-test-videos",
          workspacePath: "/work/codeshell",
          sessionId: "secret-session-id",
          reusedSession: false,
        },
        session: {
          agentSessionId: "secret-session-id",
          title: "mimi-test-videos",
          workspaceDisplayName: "codeshell",
          runState: "running",
          queueDepth: 0,
          lastActivityAt: 1,
          pendingDecisionCount: 0,
          freshness: { source: "live-event", observedAt: 1, workerState: "active" },
        },
        onOpen: () => {},
      }),
    );

    expect(html).toContain('data-pet-delegation-card="true"');
    expect(html).toContain("已派出 Session");
    expect(html).toContain("执行中");
    expect(html).toContain("打开 Session");
    expect(html).not.toContain("secret-session-id");
    expect(html).not.toContain("<button disabled");
  });

  test("maps terminal outcomes to their explicit card state", () => {
    expect(
      petDelegationDisplayState({
        agentSessionId: "failed",
        runState: "terminal",
        queueDepth: 0,
        lastActivityAt: 1,
        pendingDecisionCount: 0,
        terminal: { status: "failed", at: 1 },
        freshness: { source: "disk", observedAt: 1, workerState: "reclaimed" },
      }),
    ).toBe("failed");
  });
});
