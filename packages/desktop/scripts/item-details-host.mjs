/** Record only validated public reads and notifications from a disposable SQLite history. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { sessionV3, sessionV3Notifications } from "@cjhyy/code-shell-core/session-v2";
import {
  home,
  entry,
  session,
  started,
  call,
  result,
  say,
  user,
  done,
  nothingPending,
  cleanupHistoryFixtures,
} from "../../host/src/services/session-history-pages.fixture.ts";
import { createSessionHistoryWorker } from "../../host/src/services/session-history-worker.ts";
import { publishedHead } from "../../host/src/services/session-directory-activity.ts";
import { readLiveChanges } from "../../host/src/services/session-live-read.ts";
import {
  SessionLiveConnection,
  SessionLiveSource,
} from "../../host/src/services/session-live-subscriptions.ts";

const h = home(),
  sessionId = "history",
  runId = "first",
  address = { hostId: "host", sessionId };
const worker = createSessionHistoryWorker(h.v2, h.root);
const source = new SessionLiveSource(),
  notices = [],
  steps = [],
  details = [];
const long = (name, count = 22000) => "字".repeat(count) + "🍊" + name;
const ask = (id, question) => [
  {
    runId,
    type: "tool_use_start",
    toolCall: {
      id,
      toolName: "sample",
      presentation: "question",
      args: { question: "选择" + id + "？" },
    },
  },
  { runId, type: "tool_result", result: { id, toolName: "sample", question, result: "other" } },
];
const end = (id, modelStop, text) => ({
  ...done(id, text),
  outcome: { didWork: true, backgroundPending: false, modelStop },
});
let sub, sync;
try {
  const s = session(h, sessionId);
  s.write([
    started(runId),
    {
      type: "context_transfer",
      runId,
      sourceSessionId: "previous",
      sourceEventCount: 1,
      summary: long("交接末段"),
    },
    user(runId, "先检查"),
    call(runId, "command"),
    result(runId, "command", "工具已展开"),
  ]);
  const head = publishedHead(h.root, sessionId);
  assert.ok(head.coverage);
  const context = { ...address, access: "fixture", expectedCoverageIdentity: head.coverage };
  function read(method, params, extra = {}) {
    const schema = sessionV3["session-v2/" + method];
    const reply = worker.read({
      read: method,
      params: schema.params.parse(params),
      context: { ...context, ...extra },
    });
    assert.equal(reply.status, "ok");
    assert.ok(Buffer.byteLength(JSON.stringify(reply.result)) + 1024 <= 1024 * 1024);
    return schema.result.parse(reply.result);
  }
  const open = () =>
    read(
      "sessions/open",
      { ...address, initialTurnsPage: { itemsView: "full", limit: 10 } },
      { session: { ...entry(sessionId), ...address }, pending: nothingPending },
    );
  const initial = open();
  sub = new SessionLiveConnection({
    source,
    read: (params) =>
      readLiveChanges(params, {
        context,
        read: async (cmd) => worker.read(cmd),
        assertCurrent() {},
      }),
    send({ method, params }) {
      const verified = sessionV3Notifications[method].parse(params);
      assert.ok(Buffer.byteLength(JSON.stringify(verified)) + 1024 <= 1024 * 1024);
      notices.push({ method, params: verified });
      if (method === "session-v2/synchronized") sync.resolve(params.watermark);
      return true;
    },
  });
  const subscribe = async (since) => {
    const ack = await sub.request("session-v2/sessions/subscribe", {
      ...address,
      incarnation: initial.incarnation,
      since,
      view: "full",
    });
    assert.ok(!("error" in ack));
    sync = Promise.withResolvers();
    ack.delivered();
    await sync.promise;
    return { reply: ack.result, notices: notices.splice(0) };
  };
  const first = await subscribe(initial.watermark);
  async function publish(events) {
    sync = Promise.withResolvers();
    s.write(events);
    source.invalidate(sessionId);
    const watermark = await sync.promise;
    const check = open();
    assert.equal(check.watermark, watermark);
    const delivered = notices.splice(0);
    steps.push({ watermark, delivered });
  }
  const file = (path, diff) => ({ path, status: "modified", added: 1, removed: 1, diff });
  await publish([
    {
      type: "goal_set",
      runId,
      goalId: "g",
      revision: 1,
      objective: long("目标末段", 90000),
      replaced: false,
    },
    {
      type: "goal_progress",
      runId,
      goalId: "g",
      revision: 1,
      status: "not_met",
      round: 1,
      gaps: long("差距末段"),
      openQuestion: long("开放末段"),
    },
    {
      type: "goal_progress",
      runId,
      goalId: "g",
      revision: 1,
      status: "not_met",
      round: 2,
      waitingForUser: long("等待末段"),
      waitingForUserDetail: {
        level: "consent",
        questions: [{ id: "one", question: "是否发布？", options: [{ label: "稍后" }] }],
      },
    },
    ...ask("direct", { status: "answered", answer: long("同步末段") }),
    ...ask("later", { status: "asked", requestId: "pending" }),
    {
      runId,
      type: "turn_diff",
      turnId: runId,
      cwd: "/sample",
      complete: true,
      omissions: [],
      files: [file("a\tb", "private-row"), file("ok.ts", "@@ -1 +1 @@\n-removed\n+kept\n")],
    },
    say(runId, "保留的部分内容"),
  ]);
  const refused = end(runId, "refused", "保留的部分内容");
  const filtered = end("second", "filtered", "");
  await publish([
    refused,
    refused,
    started("second"),
    {
      ...user("second", "用户原文"),
      clientMessageId: "reply",
      asyncAnswer: { requestId: "pending", answer: long("异步末段") },
    },
    say("second", "第二段回复"),
    filtered,
    filtered,
  ]);
  const current = open();
  const rows = current.turns.flatMap((t) => t.items ?? []);
  assert.ok(!JSON.stringify([steps, current]).includes("private-row"));
  for (const field of [
    "objective",
    "gaps",
    "openQuestion",
    "waitingForUser",
    "transferSummary",
    "answer",
  ]) {
    const owners = rows.filter((i) => i[field]?.truncated);
    assert.equal(owners.length, field === "answer" ? 2 : 1);
    for (const item of owners) {
      let offset = 0;
      for (;;) {
        const request = {
          ...address,
          turnId: item.turnId,
          itemIds: [item.itemId],
          range: { field, offset, length: 256 * 1024 },
        };
        const reply = read("items/read", request);
        const part = reply.range;
        assert.equal(part.status, "ok");
        assert.equal(part.offset, offset);
        assert.ok(part.text);
        details.push({ request, reply });
        offset += Buffer.byteLength(part.text);
        if (part.end) {
          assert.equal(offset, item[field].totalLength);
          break;
        }
      }
    }
  }
  const change = rows.find((i) => i.type === "fileChange");
  assert.equal(change.files.length, 1);
  assert.equal(change.files[0].diffDeferred, true);
  const request = {
    ...address,
    turnId: runId,
    itemIds: [change.itemId],
    range: { field: "diff", path: change.files[0].path, offset: 0, length: 256 * 1024 },
  };
  const reply = read("items/read", request);
  assert.ok(reply.range.text.includes("+kept"));
  details.push({ request, reply });
  const recovery = read("sessions/changes", {
    ...address,
    incarnation: current.incarnation,
    since: current.watermark,
  });
  const rejoin = await subscribe(current.watermark);
  const stops = steps.flatMap((s) =>
    s.delivered
      .filter((n) => n.method === "session-v2/turn/completed")
      .map((n) => n.params.turn.modelStop),
  );
  assert.deepEqual(stops, ["refused", "filtered"]);
  writeFileSync(
    process.argv[2],
    JSON.stringify({ initial, first, current, steps, details, recovery, rejoin }),
  );
  console.log(
    "verified",
    initial.watermark,
    steps.map((s) => s.watermark),
    stops,
    details.map((d) => [d.request.range.field, d.request.range.offset]),
  );
} finally {
  sub?.close();
  worker.close();
  cleanupHistoryFixtures();
}
