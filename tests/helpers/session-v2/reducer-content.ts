import assert from "node:assert/strict";
import { Ledger, type Link, type Rule } from "./reducer-ledger.js";

// 人工定位每个顶层段。键为录制池编号或衍生场景名。
// [旧首次出现, 首个增量, 封口或撤销, 指定最终回复的帧]。无增量的终态另列。
// 不从任一侧的输出猜分段，也不把相同正文视为同一条。
const segments: Record<string, [number, number, number, number?][]> = {
  0: [[2, 3, 4, 5]],
  1: [[2, 3, 4, 4]],
  2: [[4, 5, 8]],
  3: [[3, 4, 5, 6]],
  4: [[3, 4, 6]],
  5: [
    [11, 12, 16],
    [76, 77, 81, 82],
  ],
  8: [[7, 8, 9, 10]],
  9: [[7, 8, 12, 13]],
  10: [
    [4, 5, 9],
    [37, 38, 42],
    [69, 70, 74, 75],
  ],
  11: [
    [6, 7, 11],
    [35, 36, 40],
    [41, 42, 43, 44],
  ],
  12: [
    [3, 4, 5],
    [20, 20, 22],
    [40, 40, 43, 43],
  ],
  13: [
    [31, 32, 33],
    [40, 41, 43, 44],
  ],
  14: [[3, 4, 5]],
  17: [
    [3, 4, 8],
    [36, 36, 40],
    [51, 51, 60],
  ],
  18: [
    [2, 3, 5],
    [16, 16, 18],
    [20, 20, 21, 21],
  ],
  19: [
    [3, 4, 8],
    [26, 26, 30],
    [37, 37, 41],
  ],
  21: [[10, 11, 14, 15]],
  23: [[13, 14, 18, 19]],
  "async-answer": [[7, 8, 12, 13]],
  "async-close": [[7, 8, 12, 13]],
  rotation: [[3, 4, 5]],
  "text-reconnect": [[4, 5, 8]],
  "takeover-codex": [[3, 4, 5, 8]],
  "takeover-claude": [[7, 8, 9, 16]],
  "drive-next-turn": [[14, 16, 20, 21]],
  "drive-worktree": [
    [2, 3, 5],
    [11, 11, 12, 12],
  ],
  "shell-exit": [[7, 8, 11, 12]],
};
const cliIds: Record<string, string> = {
  "takeover-codex": "codex-item",
  "takeover-claude": "message-uuid:block:2",
  "text-reconnect": "stream-uuid:block:1",
};

function replies(book: Ledger, key: string) {
  const requests = new Set<number>();
  for (const [index, [first, from, close, final]] of (segments[key] ?? []).entries()) {
    const request = first === from ? undefined : book.event(first, "stream_request_start");
    if (request) requests.add(first);
    const { runId, itemSource } = book.event(from, "text_delta");
    const boundary = book.sample.frames[close - 1]!.event;
    const revoked = boundary.type === "tombstone";
    const rule = revoked
      ? "revoke"
      : key === "takeover-codex"
        ? "codex"
        : key === "takeover-claude"
          ? "claude"
          : "text";
    const link = book.link(rule, first, close);
    const id = request?.messageId ?? "assistant@" + first;
    const msg = link.message(first, {
      kind: "assistant",
      id,
      text: first === from ? book.event(first, "text_delta").text : "",
      done: false,
    });
    const item = link.item(
      from,
      cliIds[key] ?? runId + ":agentMessage:" + index,
      "agentMessage",
      { text: { text: book.event(from, "text_delta").text }, status: "inProgress" },
      runId,
      undefined,
      itemSource?.channel,
    );
    let text = "";
    for (let n = from; n < close; n++) {
      if (key === "17" && n === 55) {
        assert.equal(book.event(n, "tool_result").result.id, "id23");
        continue;
      } // id23 的结果落在两段增量中间
      const delta = book.event(n, "text_delta");
      assert.equal(delta.runId, runId);
      text += delta.text;
      if (n > first) msg.update(n, { text });
      if (n > from) item.update(n, { text: { text } });
    }
    if (revoked) {
      assert.equal(boundary.messageId, id);
      msg.until = item.until = close;
      continue;
    }
    if (boundary.type === "assistant_message") {
      assert.equal(boundary.messageId, id);
      assert.equal(boundary.message.content, text);
    } else assert(["turn_complete", "tool_use_start"].includes(boundary.type));
    msg.update(close, { done: true });
    item.update(close, { status: "completed", final: final === close || undefined });
    if (final) {
      assert.equal(book.event(final, "turn_complete").text, text);
      if (final !== close) item.update(final, { final: true });
    }
    if (rule === "claude" || rule === "codex") {
      const replay = rule === "claude" ? 14 : 6;
      if (rule === "claude") {
        requests.add(13);
        assert.equal(book.event(13, "stream_request_start").messageId, id);
        link
          .message(13, { kind: "assistant", id, text: "", done: false })
          .update(15, { text: book.event(15, "assistant_message").message.content, done: true });
      }
      const echo = book.event(replay, "text_delta");
      assert.equal(echo.itemSource?.channel, "roomAgent");
      assert.equal(echo.itemSource?.itemId, itemSource?.itemId);
      assert.equal(echo.itemSource?.blockIndex, itemSource?.blockIndex);
      assert.equal(book.event(replay + 1, "assistant_message").messageId, id);
      link.refs.push(replay + 1);
      link
        .message(replay, {
          kind: "assistant",
          id: "assistant@" + replay,
          text: echo.text,
          done: false,
        })
        .update(final!, { done: true });
    }
  }
  for (const { e, at } of book.find("stream_request_start")) {
    if (e.agentId || requests.has(at)) continue;
    const aborted = key === "22" && at === 5;
    const until = key === "11" && at === 14 ? 16 : at + 1;
    book.event(until, aborted ? "turn_complete" : "tool_use_start");
    const row = book.link(aborted ? "aborted" : "empty", at, until).message(at, {
      kind: "assistant",
      id: e.messageId ?? "assistant@" + at,
      text: "",
      done: false,
    });
    if (aborted) row.update(until, { done: true });
    else row.until = until;
  }
  for (const at of key === "7" ? [5, 12] : key === "async-answer" ? [16] : []) {
    const { runId, text } = book.event(at, "turn_complete");
    assert(text);
    book
      .link("terminal", at)
      .item(at, runId + ":agentMessage:0", "agentMessage", { text: { text }, final: true }, runId);
  }
}

function users(book: Ledger) {
  for (const { e, at } of book.find("session_user_message")) {
    const nextUser = book.find("session_user_message").find((u) => u.at > at);
    const starts = book
      .find("session_started")
      .filter((s) => s.at > at && (!nextUser || s.at < nextUser.at));
    const link = book.link(
      e.asyncAnswer ? "answer" : starts.some(({ e: s }) => s.runId !== e.runId) ? "reuse" : "user",
      at,
    );
    const { text, clientMessageId, runId } = e;
    const user = link.message(at, { kind: "user", id: "user@" + at, text, clientMessageId });
    link.item(
      at,
      clientMessageId!,
      "userMessage",
      { text: { text }, clientMessageId, answers: e.asyncAnswer ? "id5" : undefined },
      runId,
    );
    for (const { e: start, at: first } of starts) {
      if (first !== at + 1 && start.runId === runId) {
        link.refs.push(first);
        continue;
      }
      user.update(first, { sourceEventId: runId, turnTiming: {} });
      const end = book
        .find("turn_complete")
        .find(({ e: t }) => !t.agentId && t.runId === start.runId)!;
      user.update(end.at, {
        turnTiming: { completed: true, completedCleanly: end.e.reason === "completed" },
      });
    }
  }
}

function files(book: Ledger) {
  for (const { at, e } of book.find("turn_diff")) {
    const { turnId, cwd, files, trackedPaths, toolCallIds, complete, omissions } = e;
    const end = book.sample.frames.length;
    const link = book.link("diff", at, end);
    const id = "turn-diff:" + turnId;
    link.message(at, {
      kind: "system",
      id,
      text: "",
      turnDiff: { turnId, cwd, files, trackedPaths, toolCallIds, complete, omissions },
    });
    const card = link.message(at, {
      kind: "files_changed",
      id: "files-changed@" + at,
      files: files.map((f) => ({
        path: cwd + "/" + f.path,
        added: f.added,
        removed: f.removed,
        count: 1,
      })),
      totalAdded: files.reduce((n, f) => n + f.added, 0),
      totalRemoved: files.reduce((n, f) => n + f.removed, 0),
      sessionDiffs: files.map((f) => ({
        path: cwd + "/" + f.path,
        toolCallId: id + ":" + cwd + "/" + f.path,
        diff: f.diff,
        capture: { cwd, complete },
      })),
    });
    card.until = end;
    link.message(end, { ...card.initial, id: "files-changed@" + end });
    link.item(
      at,
      turnId + ":fileChange:turn",
      "fileChange",
      { scope: "turn", cwd, complete, files: files.map((f) => ({ ...f, diff: { text: f.diff } })) },
      turnId,
      undefined,
      e.itemSource?.channel,
    );
  }
}

// 提问回包和模型文本独立。旧 ask_user/ask_user_answered 不在本次 stream 回放里。
function question(book: Ledger, link: Link, at: number) {
  const item = link.items[0]!;
  const result = book.event(at, "tool_result").result;
  if (link.rule === "question" || link.rule === "replayQuestion") {
    assert.equal(result.question, undefined);
    item.update(at, { status: "completed" });
    return;
  }
  assert.deepEqual(result.question, { status: "asked", requestId: "request" });
  item.update(at, { status: "waiting", requestId: "request", asynchronous: true });
  if (link.rule === "replied") {
    const reply = book.event(14, "session_user_message");
    assert.equal(reply.asyncAnswer?.requestId, "request");
    item.update(14, {
      status: "completed",
      outcome: "answered",
      answeredBy: reply.clientMessageId,
      answer: { text: reply.asyncAnswer!.answer },
    });
  } else {
    const close = book.event(14, "question_closed");
    assert.equal(close.requestId, "request");
    assert.equal(close.outcome, "session_closed");
    item.update(14, { status: "completed", outcome: "sessionClosed" });
  }
}

export function content(book: Ledger, key: string) {
  users(book);
  replies(book, key);
  files(book);
  for (const { at, e } of book.find("context_compact")) {
    const { strategy, before, after } = e;
    const link = book.link("compact", at);
    link.message(at, { kind: "context_boundary", id: "ctx@" + at, strategy, before, after });
    link.item(
      at,
      e.runId + ":contextCompaction:0",
      "contextCompaction",
      { strategy, before, after, boundary: "compact" },
      e.runId,
    );
  }
  for (const { at, e } of book.find("approval_requested")) {
    const { requestId, toolName, toolCallId, action, risk } = e;
    const { decision, decidedBy, requestId: resolved } = book.event(6, "approval_resolved");
    assert.equal(resolved, requestId);
    book
      .link("approval", at, 6)
      .item(
        at,
        requestId,
        "approval",
        {
          requestId,
          toolName,
          toolCallId,
          action: { text: action },
          risk,
          status: "waiting",
        },
        e.runId,
      )
      .update(6, { decision, decidedBy, status: "completed" });
  }
}

function parameters(args: Record<string, unknown>) {
  return {
    args: { value: args },
    command: args.command === undefined ? undefined : { text: args.command },
  };
}

// 只允许这些发起调用切换到按场景核验的结果。管理工具仍走普通规则。
const specific: Record<string, Rule> = {
  "async-answer/id5": "replied",
  "async-close/id5": "closed",
  "takeover-claude/id5": "replayQuestion",
  "room-long/id4": "long",
  "room-withheld/id4": "withheld",
  "rotation/id4": "repeat",
  "drive-next-turn/id7": "drive",
  "drive-worktree/id7": "tree",
  "drive-foreground/id23": "foreground",
  "drive-cancel/id7": "cancel",
  "drive-restart/id7": "restart",
  "shell-exit/id6": "shell",
};

export function tools(book: Ledger, key: string) {
  for (const { at, e } of book.find("tool_use_start")) {
    if (key === "takeover-claude" && at === 10) continue;
    const { id, toolName, presentation: type, args } = e.toolCall;
    assert(type);
    const deltas = book
      .find("tool_use_args_delta")
      .filter(({ e: d }) => d.runId === e.runId && d.agentId === e.agentId && d.toolCallId === id);
    const results = book
      .find("tool_result")
      .filter(({ e: r }) => r.runId === e.runId && r.agentId === e.agentId && r.result.id === id);
    const registration = book
      .find("background_work_started")
      .find(({ e: r }) => r.toolCallId === id);
    let rule: Rule = specific[key + "/" + id] ?? "tool";
    if (type === "todoList") rule = "todo";
    else if (type === "subAgent") rule = "spawn";
    else if (e.agentId) rule = "child";
    else if (type === "question" && rule === "tool") rule = "question";
    if (rule === "repeat") assert.equal(results.length, 18);
    else if (rule !== "replayQuestion") assert.equal(results.length, 1);
    const link = book.link(rule, at, ...deltas.map((d) => d.at), ...results.map((r) => r.at));
    const legacy = link.message(
      at,
      { kind: "tool", id, toolName, args: JSON.stringify(args), status: "running" },
      e.agentId,
    );
    const delta = deltas[0];
    if (delta) legacy.update(delta.at, { argsLive: delta.e.args });
    const {
      at: finish,
      e: { result },
    } = results[0]!;
    assert.equal(result.toolName, toolName);
    assert.equal(result.presentation, type);
    const failed = result.isError || result.error !== undefined;
    legacy.update(finish, {
      status: failed ? "failed" : "succeeded",
      result: result.result,
      error: result.error,
      question: result.question,
    });
    if (rule === "replayQuestion") {
      link.refs.push(10);
      assert.equal(book.event(10, "tool_use_start").toolCall.id, id);
      assert.deepEqual(deltas[1]!.e.args, delta!.e.args);
      assert.equal(results.length, 2);
    } else assert(deltas.length <= 1);
    for (const copy of results.slice(1)) assert.deepEqual(copy.e.result, result);
    if (type === "subAgent" || type === "todoList") continue;
    const item = link.item(
      at,
      e.agentId ? e.agentId + ":" + id : id,
      type,
      {
        status: "inProgress",
        toolCallId: id,
        toolName,
        ...parameters(args),
        scope: type === "fileChange" ? "tool" : undefined,
      },
      e.runId,
      e.agentId,
      e.itemSource?.channel,
    );
    if (delta) item.update(delta.at, parameters(delta.e.args));
    if (registration) continue; // 同一行由 work 的登记及回执补全
    if (type === "question") {
      question(book, link, finish);
      continue;
    }
    let body: unknown = result.result === undefined ? undefined : { text: result.result };
    if (rule === "long") {
      assert.equal(Buffer.byteLength(result.result!), 65542);
      body = {
        text: result.result!.slice(0, 65535),
        totalLength: 65542,
        utf16Length: 65540,
        truncated: true,
      };
    }
    if (rule === "withheld") {
      assert.equal(result.withheld, true);
      assert.equal(body, undefined);
    }
    item.update(finish, {
      status: failed ? "failed" : "completed",
      result: body,
      error: result.error === undefined ? undefined : { text: result.error },
      isError: failed || undefined,
      withheld: result.withheld,
    });
  }
}
