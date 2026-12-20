// Disposable production journal, SQLite worker and subscription. Reads arrive
// from the isolated browser test over stdin only when the client asks.
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { sessionV3, sessionV3Notifications } from "@cjhyy/code-shell-core/session-v2";
import {
  home,
  entry,
  session,
  started,
  user,
  nothingPending,
  cleanupHistoryFixtures,
} from "../../host/src/services/session-history-pages.fixture.ts";
import { createSessionHistoryWorker } from "../../host/src/services/session-history-worker.ts";
import { sessionHistoryReply } from "../../host/src/services/session-history-reply.ts";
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
const worker = createSessionHistoryWorker(h.v2, h.root),
  source = new SessionLiveSource(),
  s = session(h, sessionId);
s.write([started(runId), user(runId, "观察结果")]);
const context = {
  ...address,
  access: "fixture",
  expectedCoverageIdentity: publishedHead(h.root, sessionId).coverage,
};
const notices = [];
let sync, images, many;
const sub = new SessionLiveConnection({
  source,
  read: (params) =>
    readLiveChanges(params, { context, read: async (cmd) => worker.read(cmd), assertCurrent() {} }),
  send({ method, params }) {
    notices.push({ method, params: sessionV3Notifications[method].parse(params) });
    if (method === "session-v2/synchronized") sync.resolve(params.watermark);
    return true;
  },
});
async function dispatch(method, params) {
  if (method === "seed") {
    images = params.pair;
    many = params.many;
    const [first, second] = images;
    const blocks = [
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: first } },
      { type: "text", text: "caption" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: second } },
    ];
    const mixed = many.flatMap((data) => [
      { type: "text", text: "caption" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
      { type: "image", source: { type: "base64", media_type: "image/png", data } },
    ]);
    const events = [];
    for (const [id, toolName, flags] of [
      ["shot1", "browser_observe", {}],
      ["r1", "Read", {}],
      ["private", "view_image", { sensitive: true }],
      ["hidden", "view_image", { uiVisibility: "hidden" }],
      ["held", "view_image", { withheld: true }],
      ["local", "view_image", {}],
      ["many", "browser_observe", {}],
    ]) {
      const args = id === "shot1" ? { mode: "vision" } : {};
      events.push(
        {
          type: "tool_use_start",
          runId,
          toolCall: { id, toolName, args, uiVisibility: flags.uiVisibility },
        },
        {
          type: "tool_result",
          runId,
          result: {
            id,
            toolName,
            result: id === "shot1" ? "[screenshot loaded]" : "ok",
            ...flags,
            contentBlocks:
              id === "r1"
                ? undefined
                : id === "local"
                  ? blocks.slice(2)
                  : id === "shot1"
                    ? blocks
                    : mixed,
          },
        },
      );
    }
    sync = Promise.withResolvers();
    s.write(events);
    source.invalidate(sessionId);
    const watermark = await sync.promise;
    const delivered = notices.splice(0);
    const item = delivered.find((n) => n.params.item?.itemId === "shot1" && n.params.item.images)
      ?.params.item;
    assert.equal(item.status, "completed");
    assert.deepEqual(
      item.images.map((i) => i.totalLength),
      images.map((d) => d.length),
    );
    const row = delivered.find((n) => n.params.item?.itemId === "many" && n.params.item.images)
      ?.params.item;
    assert.equal(row.imageCount, 25);
    assert.deepEqual(
      row.images.map((i) => i.totalLength),
      many.slice(0, 12).map((d) => d.length),
    );
    return { watermark, delivered };
  }
  if (method === "takeover") {
    sync = Promise.withResolvers();
    s.write([
      {
        type: "background_work_started",
        runId,
        workKind: "shell",
        workId: "replacement-" + params.id,
        toolCallId: params.id,
        background: true,
      },
    ]);
    source.invalidate(sessionId);
    const watermark = await sync.promise;
    return { watermark, delivered: notices.splice(0) };
  }
  if (method === "session-v2/sessions/subscribe") {
    const ack = await sub.request(method, params);
    assert.ok(!("error" in ack));
    sync = Promise.withResolvers();
    ack.delivered();
    await sync.promise;
    return { reply: ack.result, delivered: notices.splice(0) };
  }
  const schema = sessionV3[method];
  const command = {
    read: method.slice("session-v2/".length),
    params: schema.params.parse(params),
    context:
      method === "session-v2/sessions/open"
        ? { ...context, session: { ...entry(sessionId), ...address }, pending: nothingPending }
        : context,
  };
  const raw = worker.read(command);
  const reply = sessionHistoryReply(command, raw);
  if ("error" in reply) console.error(method, params.sessionId, raw.status, reply.error.code);
  assert.ok("result" in reply);
  const answer = schema.result.parse(reply.result);
  assert.ok(Buffer.byteLength(JSON.stringify(answer)) + 1024 <= 1024 * 1024);
  if (answer.imagePage) {
    assert.equal(params.itemIds[0], "many");
    const { offset } = params.imagePage;
    assert.deepEqual(
      answer.imagePage.images.map((i) => i.totalLength),
      many.slice(offset, offset + 12).map((d) => d.length),
    );
    assert.equal(answer.data[0].images.length, 12);
    assert.equal(answer.data[0].imageCount, 25);
  }
  if (answer.range) {
    const { text, offset, imageIndex } = answer.range;
    const data =
      params.itemIds[0] === "many"
        ? many[imageIndex]
        : images[params.itemIds[0] === "local" ? 1 : imageIndex];
    assert.equal(text, data.slice(offset, offset + text.length));
  }
  return answer;
}
try {
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, params } = JSON.parse(line);
    const answer = await dispatch(method, params);
    if (images && !answer.range)
      for (const data of [...images, ...many])
        assert.ok(!JSON.stringify(answer).includes(data.slice(0, 100)));
    process.stdout.write(JSON.stringify(answer) + "\n");
  }
} finally {
  sub.close();
  worker.close();
  cleanupHistoryFixtures();
}
