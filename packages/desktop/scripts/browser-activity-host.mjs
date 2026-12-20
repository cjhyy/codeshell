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
let sync;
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
  if (method === "publish") {
    const events = [];
    const step = (id, operation, fields = {}, uiVisibility = "milestones") => {
      const browser = { operation, milestone: true, ...fields };
      const toolName =
        operation === "navigate"
          ? "browser_navigate"
          : ["snapshot", "vision"].includes(operation)
            ? "browser_observe"
            : "browser_act";
      events.push(
        {
          type: "tool_use_start",
          runId,
          toolCall: { id, toolName, uiVisibility, browser, args: {} },
        },
        {
          type: "tool_result",
          runId,
          result: {
            id,
            toolName,
            uiVisibility,
            browser,
            ...(operation === "vision" && {
              contentBlocks: [
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: "image/png",
                    data: "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAHUlEQVR4AWTIsQkAAADCsOL/P+sqWugSGdyL6SAAAAD//7Xpw9QAAAAGSURBVAMAU7oH/8VQya4AAAAASUVORK5CYII=",
                  },
                },
              ],
            }),
            result: uiVisibility === "hidden" ? "restricted-marker" : "ok",
          },
        },
      );
    };
    if (params === "seed") {
      step("nav", "navigate");
      events.push({ type: "text_delta", runId, text: "查看表单" });
      step("look", "vision");
      step("hidden", "click", {}, "hidden");
      events.push(
        { type: "tool_use_start", runId, toolCall: { id: "other", toolName: "Read", args: {} } },
        {
          type: "tool_result",
          runId,
          result: { id: "other", toolName: "Read", result: "ordinary" },
        },
      );
      step("move", "scroll", { code: "NO_PROGRESS", failed: true });
      step("save", "download", { downloads: [{ id: "sample", state: "running" }] });
      events.push({ type: "steer_injected", runId, text: "继续检查" });
      for (const [i, id] of [
        "one",
        "two",
        "lost",
        "foreign",
        "slow",
        "history",
        "revoke",
      ].entries()) {
        step(id, i === 1 ? "snapshot" : "request_takeover", {
          takeover: {
            id: "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"),
            reason: "verification",
            state: i === 5 ? "returned" : "waiting",
          },
        });
      }
      events.push({ type: "turn_complete", runId, reason: "completed", text: "Report ready" });
    } else if (params === "replace") {
      events.push({
        type: "background_work_started",
        runId,
        workKind: "shell",
        workId: "job",
        toolCallId: "slow",
        background: true,
      });
    } else {
      events.push({
        type: "background_agent_completed",
        runId,
        browserWork: { kind: "download", id: "sample" },
        agentId: "browser-download-sample",
        status: "completed",
        enqueuedAt: 10,
        description: "restricted-marker",
        finalText: "restricted-marker",
      });
    }
    sync = Promise.withResolvers();
    s.write(events);
    source.invalidate(sessionId);
    const watermark = await sync.promise;
    const delivered = notices.splice(0);
    assert.ok(!JSON.stringify(delivered).includes("restricted-marker"));
    assert.ok(!delivered.some((n) => n.params.item?.itemId === "hidden"));
    if (params !== "replace")
      assert.ok(
        delivered.some(
          (n) =>
            n.params.item?.itemId === "save" &&
            n.params.item.browser.downloads[0].state ===
              (params === "seed" ? "running" : "completed"),
        ),
      );
    return { watermark, delivered };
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
  assert.ok(!JSON.stringify(answer).includes("restricted-marker"));
  return answer;
}
try {
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, params } = JSON.parse(line);
    const answer = await dispatch(method, params);
    process.stdout.write(JSON.stringify(answer) + "\n");
  }
} finally {
  sub.close();
  worker.close();
  cleanupHistoryFixtures();
}
