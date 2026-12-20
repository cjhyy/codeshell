/** Disposable journal, SQLite, real v3 reads and a single live subscription.
 * Executed by Bun under the isolated browser runner. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { sessionV3, sessionV3Notifications } from "@cjhyy/code-shell-core/session-v2";
import {
  cleanupHistoryFixtures,
  entry,
  home,
  session,
  started,
  done,
  user,
  say,
  nothingPending,
} from "../../host/src/services/session-history-pages.fixture.ts";
import { publishedHead } from "../../host/src/services/session-directory-activity.ts";
import { createSessionHistoryWorker } from "../../host/src/services/session-history-worker.ts";
import { readLiveChanges } from "../../host/src/services/session-live-read.ts";
import {
  SessionLiveConnection,
  SessionLiveSource,
} from "../../host/src/services/session-live-subscriptions.ts";

const h = home(),
  sessionId = "files",
  address = { sessionId, hostId: "host" };
const worker = createSessionHistoryWorker(h.v2, h.root);
const source = new SessionLiveSource(),
  notices = [];
let subscription;
try {
  const s = session(h, sessionId);
  const turnId = "first",
    runId = "second",
    cwd = "/sample/repo",
    path = cwd + "/src/a.ts",
    lost = cwd + "/src/omit.ts";
  const trackedPaths = [
    path,
    lost,
    ...Array.from({ length: 140 }, (_, i) => cwd + "/src/还原-" + i + ".ts"),
  ];
  const captureSource = {
    kind: "git",
    scope: "turn-files",
    worktree: cwd,
    repository: "/sample/root",
    branch: "topic",
    commit: "b".repeat(40),
  };
  const snapshot = (capturedAt, word, extra = {}) => ({
    type: "turn_diff",
    runId,
    turnId,
    cwd,
    capturedAt,
    captureSource,
    trackedPaths,
    toolCallIds: ["edit1", "edit2"],
    files: word
      ? [
          {
            path,
            status: "modified",
            added: 1,
            removed: 1,
            diff: [
              "diff --git a/src/a.ts b/src/a.ts",
              "--- a/src/a.ts",
              "+++ b/src/a.ts",
              "@@ -399,3 +399,3 @@",
              " before",
              "-original",
              "+" + word,
              " after",
              "",
            ].join("\n"),
          },
        ]
      : [],
    complete: true,
    omissions: [],
    ...extra,
  });
  s.write([
    started(turnId),
    user(turnId, "整理本轮修改"),
    snapshot(1000, "first-value", { runId: turnId }),
    done(turnId, "第一轮完成"),
    started(runId),
    user(runId, "继续检查"),
    say(runId, "第二轮仍在进行"),
  ]);
  const head = publishedHead(h.root, sessionId);
  assert.ok(head.coverage);
  const context = { ...address, access: "fixture", expectedCoverageIdentity: head.coverage };
  function read(method, params, extra = {}) {
    const schema = sessionV3["session-v2/" + method];
    const response = worker.read({
      read: method,
      params: schema.params.parse(params),
      context: { ...context, ...extra },
    });
    assert.equal(response.status, "ok");
    return schema.result.parse(response.result);
  }
  function open() {
    return read(
      "sessions/open",
      { ...address, initialTurnsPage: { itemsView: "full", limit: 10 } },
      { session: { ...entry(sessionId), ...address }, pending: nothingPending },
    );
  }
  const initial = open(),
    steps = [];
  let sync;
  subscription = new SessionLiveConnection({
    source,
    read: (params) =>
      readLiveChanges(params, {
        context,
        read: async (cmd) => worker.read(cmd),
        assertCurrent() {},
      }),
    send({ method, params }) {
      notices.push({ method, params: sessionV3Notifications[method].parse(params) });
      if (method === "session-v2/synchronized") sync?.resolve(params.watermark);
      return true;
    },
  });
  const ack = await subscription.request("session-v2/sessions/subscribe", {
    ...address,
    incarnation: initial.incarnation,
    since: initial.watermark,
    view: "full",
  });
  assert.ok(!("error" in ack));
  async function advance(events) {
    sync = Promise.withResolvers();
    if (events) {
      s.write(events);
      source.invalidate(sessionId);
    } else ack.delivered();
    const watermark = await sync.promise;
    const current = open();
    assert.equal(watermark, current.watermark);
    const row = current.turns
      .flatMap((t) => t.items ?? [])
      .find((i) => i.scope === "turn" && i.turnId === turnId);
    assert.ok(row);
    const delivered = notices.splice(0);
    assert.ok(!JSON.stringify([current, delivered]).includes("original"));
    const details = [];
    function detail(params) {
      const request = { ...address, turnId, itemIds: [row.itemId], ...params };
      details.push({ request, reply: read("items/read", request) });
    }
    if (row.files?.length) {
      detail({ range: { field: "diff", path, offset: 0, length: 256 * 1024 } });
      detail({ filePage: { offset: 128, updatedOrdinal: row.updatedOrdinal } });
    }
    steps.push({ watermark, row, details, delivered });
  }
  await advance();
  await advance([
    snapshot(3000, "updated-value", {
      complete: false,
      omissions: [{ path: lost, reason: "超出捕获范围" }],
    }),
  ]);
  await advance([
    snapshot(2000, "late"),
    snapshot(5000, "unknown", { turnId: "absent" }),
    snapshot(6000, "child", { agentId: "child" }),
  ]);
  const current = open();
  const recovery = read("sessions/changes", {
    ...address,
    incarnation: initial.incarnation,
    since: current.watermark,
  });
  const rejoin = await subscription.request("session-v2/sessions/subscribe", {
    ...address,
    incarnation: initial.incarnation,
    since: current.watermark,
    view: "full",
  });
  assert.ok(!("error" in rejoin));
  rejoin.delivered();
  const joined = notices.splice(0);
  assert.ok(joined.some((n) => n.method === "session-v2/synchronized"));
  await advance([snapshot(4000), snapshot(3500, "resurrected")]);
  assert.deepEqual(
    steps.map((step) => step.row.capturedAt),
    [1000, 3000, 3000, 4000],
  );
  assert.deepEqual(
    steps.map((step) => step.row.ordinal),
    Array(4).fill(steps[0].row.ordinal),
  );
  assert.deepEqual(steps[3].row.files ?? [], []);
  assert.equal(steps[1].row.updatedOrdinal, steps[2].row.updatedOrdinal);
  assert.ok(steps[1].delivered.some((n) => n.params.item?.capturedAt === 3000));
  writeFileSync(
    process.argv[2],
    JSON.stringify({
      initial,
      reply: ack.result,
      steps,
      current,
      recovery,
      rejoin: rejoin.result,
      joined,
    }),
  );
  console.log(
    "SQLite + live",
    steps.map((s) => [
      s.watermark,
      s.row.ordinal,
      s.row.updatedOrdinal,
      s.row.capturedAt,
      s.delivered.length,
    ]),
  );
} finally {
  subscription?.close();
  worker.close();
  cleanupHistoryFixtures();
}
