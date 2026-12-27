import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HubApprovalCard } from "./HubApprovalCard.js";
import type { ApprovalRequestPayload } from "./protocol.js";

function question(expiresAt?: number): ApprovalRequestPayload {
  return {
    requestId: "r1",
    sessionId: "s1",
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    request: {
      toolName: "__ask_user__",
      args: {
        question: "允许写入？",
        options: [{ label: "允许本次" }, { label: "拒绝" }],
        optionsOnly: true,
      },
      description: "允许写入？",
    },
  };
}

function render(payload: ApprovalRequestPayload): string {
  return renderToStaticMarkup(
    <HubApprovalCard payload={payload} busy={false} connected onDecide={() => {}} />,
  );
}

describe("HubApprovalCard deadline", () => {
  test("an open question shows its remaining time and stays answerable", () => {
    const html = render(question(Date.now() + 125_000));
    expect(html).toMatch(/2:0\d 后未回答将自动跳过/);
    expect(html).not.toMatch(/<button[^>]*\sdisabled=""/);
  });

  test("a passed deadline locks every control", () => {
    const html = render(question(Date.now() - 1));
    expect(html).toContain("已超时，不能再回答");
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) expect(button).toMatch(/\sdisabled=""/);
  });

  test("tool approvals say they will be refused, and no deadline shows no countdown", () => {
    const tool = question(Date.now() + 60_000);
    tool.request = { toolName: "Write", args: { file_path: "/tmp/x" }, riskLevel: "medium" };
    expect(render(tool)).toMatch(/\d:\d\d 后未处理将自动拒绝/);
    expect(render(question())).not.toContain("自动");
  });
});

test("HubApprovalCard names an MCP tool by its server and the tool there", () => {
  const request = {
    toolName: "mcp____send_1a2b3c4d",
    mcp: { server: "微信", tool: "send" },
    args: {},
  };
  const html = render({ requestId: "r1", request });
  expect(html).toContain("微信 · send");
  expect(html).not.toContain("mcp____send");
});

describe("HubApprovalCard model questions", () => {
  function modelQuestion(expiresAt?: number, recommended = true): ApprovalRequestPayload {
    return {
      requestId: "m1",
      sessionId: "s1",
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      request: {
        toolName: "__ask_user__",
        description: "哪里的样式奇怪？",
        args: {
          question: "哪里的样式奇怪？",
          skippable: true,
          ...(expiresAt !== undefined ? { keepWaitable: true } : {}),
          options: [
            { label: "工作台画布", description: "canvas" },
            {
              label: "对照审阅页",
              description: "review",
              ...(recommended ? { recommended: true } : {}),
            },
          ],
        },
      },
    };
  }
  const renderModel = (payload: ApprovalRequestPayload) =>
    renderToStaticMarkup(
      <HubApprovalCard
        payload={payload}
        busy={false}
        connected
        onDecide={() => {}}
        onKeepWaiting={async () => {}}
      />,
    );

  test("names its default, offers 一直等, Skip, and marks the recommendation", () => {
    const html = renderModel(modelQuestion(Date.now() + 90_000));
    expect(html).toMatch(/1:[23]\d 后未回答将自动选择「对照审阅页」/);
    expect(html).toContain("一直等");
    expect(html).toContain("对照审阅页（推荐）");
    expect(html).toContain("跳过");
    expect(html).not.toContain(">拒绝<");
  });

  test("without a recommendation it says it will skip; kept open shows no clock", () => {
    expect(renderModel(modelQuestion(Date.now() + 90_000, false))).toMatch(/后未回答将自动跳过/);
    const kept = renderModel(modelQuestion(undefined));
    expect(kept).not.toContain("一直等");
    expect(kept).not.toContain("后未回答");
    expect(kept).toContain("跳过");
  });

  test("a multi-select default marks every recommended option", () => {
    const payload = modelQuestion(Date.now() + 90_000);
    payload.request.args.multiSelect = true;
    (payload.request.args.options as Array<Record<string, unknown>>)[0]!.recommended = true;
    const html = renderModel(payload);
    expect(html).toContain("工作台画布（推荐）");
    expect(html).toContain("对照审阅页（推荐）");
    expect(html).toContain("自动选择「工作台画布, 对照审阅页」");
  });
});

test("tool arguments are readable without opening another view and secrets stay masked", () => {
  const payload = question();
  payload.request = {
    toolName: "Write",
    args: { file_path: "/tmp/file", content: "visible-tail", apiKey: "secret-value" },
    riskLevel: "medium",
  };
  const html = render(payload);
  expect(html).not.toContain("<details");
  expect(html).toContain("visible-tail");
  expect(html).not.toContain("secret-value");
  payload.request.args.content = "字".repeat(350_000);
  const limited = render(payload);
  expect(limited).toContain("没有全部显示");
  const buttons = limited.match(/<button[^>]*>/g) ?? [];
  expect(buttons).toHaveLength(2);
  expect(buttons[0]).toContain("disabled");
  expect(buttons[1]).not.toContain("disabled");
});
