import React from "react";
import { createRoot } from "react-dom/client";
import type { Notice } from "@cjhyy/code-shell-session-client";
import type { SessionV3Result } from "@cjhyy/code-shell-core/session-v2";
import { SessionMessages } from "../messages/session/SessionMessages";
import {
  fixture,
  user,
  delta,
  done,
  tool,
  result,
  project,
  type Opened,
} from "../../../scripts/session-items-fixture";

const root = createRoot(document.getElementById("mount")!);
type Wire = Awaited<ReturnType<typeof fixture>>;
let f: Wire;
let retired: string;
async function show(next: Wire, id: string) {
  f?.client.dispose();
  f = next;
  await f.client.open(id);
  root.render(<SessionMessages client={f.client} />);
}

type Capture = {
  initial: Opened;
  online: { reply: SessionV3Result<"session-v2/sessions/subscribe">; events: Notice[] };
};
export async function replay({ initial, online }: Capture) {
  await show(
    await fixture([], {
      "session-v2/sessions/open": () => initial,
      "session-v2/sessions/subscribe": () => online.reply,
    }),
    initial.session.sessionId,
  );
  for (const event of online.events) f.receiver.notice({ ...event, epoch: online.reply.epoch });
  return f.client.current!.state.watermark;
}

export async function history() {
  const frames = Array.from({ length: 96 }, (_, i) =>
    [
      user("检查模块 " + i),
      ...(i === 95
        ? [delta("准备就绪")]
        : [
            tool("same", "commandExecution", { command: "echo " + i }),
            result("same", "ok"),
            done("**核查完成** · " + i, { durationMs: 3100 }),
          ]),
    ].map((frame) => ({ ...frame, runId: "row-" + i })),
  ).flat();
  const { open } = project(frames);
  const rows = open.turns.slice().reverse();
  const other = project([user("另一会话")], "other").open;
  const wire = await fixture(
    [],
    {
      "session-v2/sessions/open": ({ sessionId }) =>
        sessionId === "other"
          ? other
          : { ...open, turns: open.turns.slice(0, 10), backwardsCursor: "85" },
      "session-v2/turns/list": ({ cursor, sortDirection }) => {
        const older = sortDirection === "desc";
        const from = Number(cursor ?? (older ? 95 : 0));
        const data = older
          ? rows.slice(Math.max(0, from - 7), from + 1).reverse()
          : rows.slice(from, from + 8);
        const next = from + (older ? -8 : 8);
        return {
          data,
          backwardsCursor: String(from),
          nextCursor: rows[next] ? String(next) : undefined,
        };
      },
    },
    20,
  );
  await show(wire, "s");
  retired = f.subscription();
}

export async function switchTo(id: string) {
  await f.client.open(id);
}
export function write(phase: string) {
  const item = f.client.current!.state.items.find(
    (i) => i.type === "agentMessage" && i.turnId === "row-95",
  );
  if (item?.type !== "agentMessage") throw Error("missing live tail");
  f.send(
    "session-v2/item/agentMessage/delta",
    {
      turnId: item.turnId,
      itemId: item.itemId,
      offset: item.text.text.length,
      delta: "\n\n" + phase + "\n\n" + "内容更新。".repeat(400),
    },
    phase === "迟到内容" ? retired : f.subscription(),
  );
}
export function report() {
  const { anchor, turns } = f.client.current!.state;
  return {
    anchor,
    ids: turns.map((t) => t.turnId),
    pages: f.calls
      .filter((c) => c.method === "session-v2/turns/list")
      .map((c) => [c.params.sortDirection, c.params.cursor]),
  };
}

const approvals: string[] = [];
export async function review() {
  const path = "src/format.ts";
  const patch =
    "diff --git a/src/format.ts b/src/format.ts\n--- a/src/format.ts\n+++ b/src/format.ts\n@@ -1,3 +1,3 @@\n export function formatLabel(label: string) {\n-  return label;\n+  return label.trim();\n }";
  const wire = await fixture([
    user("移除标签首尾的空白，展示改动，运行测试前先让我确认。"),
    delta("我会检查格式化函数，保留字符串中间的空格。"),
    tool("read", "fileRead", { path }),
    result("read", "ok"),
    { type: "tool_summary", toolCallIds: ["read"], summary: path },
    {
      type: "agent_start",
      agentId: "review",
      name: "边界检查",
      description: "核对空字符串和内部空格",
    },
    { ...delta("空字符串仍返回空字符串，中间的空格不会被合并。"), agentId: "review" },
    { type: "agent_end", agentId: "review", text: "已核对两种输入。" },
    {
      type: "turn_diff",
      turnId: "run",
      cwd: "workspace",
      complete: true,
      omissions: [],
      files: [{ path, status: "modified", added: 1, removed: 1, diff: patch }],
    },
    {
      type: "approval_requested",
      toolName: "sample",
      requestId: "review-request",
      action: "运行格式化单元测试",
      risk: "low",
    },
  ]);
  await show(wire, "s");
  const item = f.client.current!.state.items.find((i) => i.type === "approval")!;
  f.send("session-v2/session/status", {
    status: {
      sessionId: "s",
      runState: "waiting",
      pending: {
        questions: [],
        approvals: [{ turnId: item.turnId, itemId: item.itemId, requestId: "review-request" }],
      },
    },
  });
  root.render(
    <SessionMessages
      client={f.client}
      actions={{ onApproval: ({ request }) => approvals.push(request.requestId) }}
    />,
  );
}
export function blurAndInspect() {
  f.receiver.foreground(false);
  return approvals;
}

// The stream is deliberately made of individual validated delta notifications.
// Its owner, starting offset and child address come from the loaded projection.
export async function sequence() {
  await show(
    await fixture([
      user("首次检查"),
      tool("same"),
      done("", { reason: "aborted_tools" }),
      ...[
        user("继续检查", "again"),
        tool("same"),
        result("same", "ok"),
        { type: "steer_injected" as const, text: "顺便检查依赖" },
        done("已检查", { durationMs: 8000 }),
      ].map((event) => ({ ...event, runId: "continued" })),
      ...[
        user("检查详细过程", "last"),
        {
          type: "goal_progress" as const,
          goalId: "g",
          revision: 1,
          round: 1,
          status: "approaching_limit",
        },
        { type: "goal_progress" as const, goalId: "g", revision: 1, round: 2, status: "exhausted" },
        { type: "agent_start" as const, agentId: "worker", description: "检查模块" },
        { type: "thinking_delta" as const, text: "仅子代理可见", agentId: "worker" },
        { ...delta("起始"), agentId: "worker" },
        delta("主回复保持不动"),
      ].map((event) => ({ ...event, runId: "current" })),
    ]),
    "s",
  );
}
export function streamChild() {
  const item = f.client.current!.state.visibleItems.find(
    (i) => i.parentItemId === "worker" && i.type === "agentMessage",
  );
  if (item?.type !== "agentMessage") throw Error("missing loaded child");
  const { itemId, turnId } = item;
  for (let i = 0; i < 10000; i++)
    f.send("session-v2/item/agentMessage/delta", {
      itemId,
      turnId,
      offset: item.text.text.length + i,
      delta: "文",
    });
}
