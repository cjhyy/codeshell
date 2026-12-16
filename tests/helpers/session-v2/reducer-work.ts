import assert from "node:assert/strict";
import { Ledger, type Link } from "./reducer-ledger.js";

// 旧系统行是固定的展示结果，不从文字还原状态或工具标识。
const markers: Record<string, string> = {
  "6": "✓ 后台任务完成:Result",
  "7": "✓ 后台任务完成:Result",
  "11": "✓ 后台命令完成:Task",
  "19": "后台任务已取消:Error",
  "20": "✓ 后台任务完成:Result",
  "22": "✗ 后台命令失败:Task · Error",
  "23": "✓ 后台任务完成:Result",
  "drive-next-turn": "✓ 后台任务完成:Result",
  "drive-worktree": "✓ 后台任务完成:Result",
  "drive-foreground": "✓ 后台任务完成:Result",
  "drive-cancel": "后台任务已取消:Error",
  "drive-restart": "✗ 后台任务失败:Interrupted by Host restart",
  "shell-exit": "✗ 后台命令失败:Task · 退出码 7",
};

function marker(link: Link, key: string, at: number) {
  assert(markers[key]);
  link.message(at, { kind: "system", id: "bg-done@" + at, text: markers[key] });
}

export function agents(book: Ledger, key: string) {
  for (const { at, e } of book.find("agent_start")) {
    const { agentId, description } = e;
    const { at: end, e: result } = book.find("agent_end")[0]!;
    assert.equal(result.agentId, agentId);
    const link = book.link(key === "5" ? "agent" : "native", at, end);
    const old = link.message(at, {
      kind: "agent",
      id: agentId,
      description,
      done: false,
      textBuffer: "",
    });
    const agent = link.item(at, agentId, "subAgent", {
      agentKind: "native",
      agentId,
      description,
      status: "inProgress",
      childCount: 0,
    });
    const bg = book.find("agent_backgrounded")[0];
    if (bg) {
      old.update(bg.at, { backgrounded: true });
      agent.update(bg.at, { background: true });
      const receipt = book.find("background_agent_completed")[0]!;
      assert.equal(receipt.e.agentId, agentId);
      assert.equal(receipt.e.finalText, result.text);
      marker(link, key, receipt.at);
    }
    // 旧 textBuffer 的三个区间属于同一张卡。子工具另按 agentId 和调用 id 逐项比。
    const chunks = book.find("text_delta").filter((d) => d.e.agentId === agentId);
    const textBefore = (n: number) =>
      chunks
        .filter((d) => d.at < n)
        .map((d) => d.e.text)
        .join("");
    for (const { at: first, e: request } of book.find("stream_request_start")) {
      if (request.agentId === agentId)
        old.update(first, {
          streamingTextRequest: {
            messageId: request.messageId,
            startOffset: textBefore(first).length,
          },
        });
    }
    for (const { at: n } of chunks) old.update(n, { textBuffer: textBefore(n + 1) });
    old.update(end, { done: true, backgrounded: false, text: result.text, textBuffer: "" });
    if (key === "5") {
      for (const [index, from] of [32, 44, 60].entries()) {
        const text = (through: number) =>
          chunks
            .filter((d) => d.at >= from && d.at <= through)
            .map((d) => d.e.text)
            .join("");
        const child = link.item(
          from,
          agentId + ":agentMessage:" + index,
          "agentMessage",
          { text: { text: text(from) }, status: "inProgress" },
          "id2",
          agentId,
        );
        for (let n = from + 1; n < from + 4; n++) child.update(n, { text: { text: text(n) } });
        child.update(from + 4, { status: "completed" });
      }
      assert.equal(
        book.event(64, "assistant_message").message.content,
        book.event(65, "turn_complete").text,
      );
    }
    const childFrames = key === "5" ? [24, 28, 32, 36, 40, 44, 48, 60] : key === "7" ? [7] : [];
    childFrames.forEach((n, i) => agent.update(n, { childCount: i + 1 }));
    const terminal = book.find("turn_complete").find((t) => t.e.agentId === agentId)!;
    link.refs.push(terminal.at);
    // 这两处只有子轮终态，没有对应增量。录制标为 text-unverified，
    // 不从脱敏的 x 和 Result 推断原文是否相同。两侧都在下一帧由 agent_end 结算。
    if (bg) {
      assert.equal(chunks.length, 0);
      assert.equal(terminal.e.text, "x");
      assert.equal(end, terminal.at + 1);
    }
    agent.update(end, { status: "completed", result: { text: result.text } });
  }
}

export function work(book: Ledger, key: string) {
  for (const { at, e } of book.find("background_agent_completed")) {
    if (!e.workKind) continue; // 原生代理的回执在 agents 里与 agent_end 一起核对
    const { agentId: workId, workKind, changedFiles, ccSessionId, description, enqueuedAt } = e;
    const shell = workKind === "shell";
    const start = book.find("background_work_started").find((s) => s.e.workId === workId);
    const origin = book
      .find("session_user_message")
      .find((u) => u.e.clientMessageId === e.originClientMessageId);
    if (key === "19") {
      assert.equal(e.originClientMessageId, "id15");
      assert.equal(origin, undefined);
    } else if (e.originClientMessageId) assert.equal(origin?.e.runId, "id2");
    const link = start
      ? book.links.find((l) => l.old[0]?.initial.id === start.e.toolCallId)!
      : book.link(
          shell ? "looseShell" : changedFiles ? "looseFiles" : origin ? "looseCli" : "orphan",
          at,
        );
    marker(link, key, at);
    // 这些片段的发起轮都是 id2，#23 和 drive-next-turn 在 id8 出现后仍归 id2。
    const mergedTree = e.worktree ? { ...start?.e.worktree, ...e.worktree } : undefined;
    const outcome = {
      status: e.status === "completed" ? ("completed" as const) : ("failed" as const),
      completedAt: enqueuedAt,
      cancelled: e.status === "cancelled" || undefined,
      result: e.finalText === undefined ? undefined : { text: e.finalText },
      error: e.error === undefined ? undefined : { text: e.error },
      exitCode: e.exitCode,
      externalSessionId: ccSessionId,
      worktree: mergedTree,
      changedFileCount: changedFiles?.length,
    };
    const cli = { agentKind: "externalCli", description, childCount: 0 };
    if (!start) {
      link.item(at, workId, shell ? "commandExecution" : "subAgent", {
        workId,
        background: true,
        ...(shell ? {} : cli),
        ...outcome,
      });
    } else {
      const {
        toolCallId,
        background,
        cli: runtime,
        originClientMessageId,
        isolation,
        worktree,
      } = start.e;
      const tool = link.items[0]!;
      assert.equal(tool.initial.itemId, toolCallId);
      assert.equal(start.e.runId, tool.initial.turnId);
      if (origin) assert.equal(originClientMessageId, origin.e.clientMessageId);
      if (shell) {
        tool.update(start.at, { workId, background });
        tool.update(at, outcome);
      } else {
        assert.equal(tool.initial.toolName, "DriveAgent");
        tool.until = start.at;
        const agent = link.item(start.at, workId, "subAgent", {
          ...cli,
          workId,
          toolCallId,
          status: "inProgress",
          cli: runtime,
          originClientMessageId,
          isolation,
          worktree,
          background: background || undefined,
        });
        for (const update of book.find("background_work_updated")) {
          assert.equal(update.e.workId, workId);
          agent.update(update.at, { externalSessionId: update.e.externalSessionId });
        }
        agent.update(at, outcome);
      }
    }
    if (changedFiles) {
      assert.equal(e.cwd, undefined);
      link.item(
        at,
        "id2:fileChange:work:" + workId,
        "fileChange",
        {
          scope: "work",
          workId,
          files: changedFiles.map((path) => ({ path })),
          worktree: mergedTree,
          completedAt: enqueuedAt,
        },
        "id2",
        undefined,
        "native",
        start ? 0 : 1,
      );
    }
  }
}
