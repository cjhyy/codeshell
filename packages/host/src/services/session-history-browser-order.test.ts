import { afterEach, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  AgentServer,
  ChatSessionManager,
  createInProcessTransport,
  ToolRegistry,
} from "@cjhyy/code-shell-core";
import { sessionItem } from "@cjhyy/code-shell-core/session-v2";
import {
  readPublishedOutputStream,
  backgroundJobRegistry,
  notificationQueue,
  restoreOutputHistoryArchive,
} from "@cjhyy/code-shell-core/internal";
import {
  cleanupHistoryFixtures,
  context,
  HOST,
  home,
  reader,
  session,
  started,
  user,
  everyItem,
  openPage,
} from "./session-history-pages.fixture.js";
import { readSessionHistoryItems } from "./session-history-read.js";
import { SESSION_HISTORY_FILE } from "./session-history-store.js";
import { createSessionHistoryWorker } from "./session-history-worker.js";
import { publishedHead } from "./session-directory-activity.js";
import { readLiveChanges } from "./session-live-read.js";
import {
  SessionLiveConnection,
  SessionLiveSource,
  type LiveNotice,
} from "./session-live-subscriptions.js";

afterEach(cleanupHistoryFixtures);
const runId = "run",
  toolName = "browser_act",
  uiVisibility = "milestones";
const frame = (id: string, browser: object) => ({
  type: "tool_result",
  runId,
  result: { id, toolName, uiVisibility, browser },
});
const transfer = (state: string) => ({
  operation: "download_status",
  milestone: true,
  downloads: [{ id: "transfer", state }],
});
const finish = {
  type: "background_agent_completed",
  runId,
  agentId: "browser-download-transfer",
  browserWork: { kind: "download", id: "transfer" },
  status: "completed",
  description: "not public",
  enqueuedAt: 7,
};

for (const hand of [true, false])
  test(
    "immediate " +
      (hand ? "handoff" : "download") +
      " travels through the real bus, journal, SQLite, incremental delivery and rebuild",
    async () => {
      const h = home(),
        sessionId = hand ? "handoff" : "download",
        id = "call";
      const s = session(h, sessionId);
      s.write([started(runId), user(runId, "test")]);
      const r = reader(h),
        first = openPage(r.pages, sessionId, { itemsView: "full" });
      const worker = createSessionHistoryWorker(h.v2, h.root);
      const source = new SessionLiveSource(),
        sent: LiveNotice[] = [];
      let sync = Promise.withResolvers<void>();
      const head = publishedHead(h.root, sessionId);
      if (!("coverage" in head)) throw Error(head.status);
      const live = new SessionLiveConnection({
        source,
        read: (p) =>
          readLiveChanges(p, {
            context: { ...context, sessionId, expectedCoverageIdentity: head.coverage },
            read: async (cmd) => worker.read(cmd),
            assertCurrent() {},
          }),
        send(n) {
          sent.push(n);
          if (n.method === "session-v2/synchronized") sync.resolve();
          return true;
        },
      });
      const [transport, client] = createInProcessTransport();
      const server = new AgentServer({
        transport,
        chatManager: new ChatSessionManager({
          runtime: {} as never,
          engineFactory() {
            throw Error("unexpected model run");
          },
        }),
        sessionDiskRoot: h.root,
        ownsBackgroundWakeups: false,
      });
      function order() {
        const types: string[] = [];
        const read = readPublishedOutputStream(h.root, sessionId, {}, ({ event }) => {
          types.push(event.type);
        });
        expect(read.status).toBe("ok");
        return types.slice(2);
      }
      try {
        const ack = await live.request("session-v2/sessions/subscribe", {
          sessionId,
          hostId: HOST,
          since: first.watermark,
          incarnation: first.incarnation,
        });
        if ("error" in ack) throw Error(ack.error.message);
        ack.delivered();
        await sync.promise;
        sync = Promise.withResolvers<void>();
        const registry = new ToolRegistry({ builtinTools: [toolName] });
        const action = hand ? "request_takeover" : "download";
        const args = hand ? { action } : { action, ref: "a" };
        const browser = {
          requestHumanTakeover: async (id: string) => ({
            ok: true,
            takeover: {
              id,
              state: "waiting",
              reason: "other",
              title: "host-only-title",
              url: "https://private.fixture.invalid/",
            },
          }),
          takeoverStatus: async (id: string) => ({
            ok: true,
            takeover: { id, state: "returned", reason: "other" },
          }),
          download: async (_: string, id: string) => ({ ok: true, pendingDownload: id }),
          downloadStatus: async (id: string) => ({
            ok: true,
            download: { id, state: "completed", filename: "sample", receivedBytes: 8 },
          }),
        };
        // Supply only the run envelope and visibility. Both the tool receipt and
        // the completion event (including their generated IDs) come from Core.
        s.write([
          {
            runId,
            type: "tool_use_start",
            toolCall: {
              id,
              toolName,
              args,
              uiVisibility,
              browser: { operation: action, milestone: true },
            },
          },
        ]);
        const result = await registry.executeTool(toolName, args, {
          ctx: { browser, toolCallId: id, sessionId } as any,
        });
        expect(order()).toEqual(["tool_use_start", "background_agent_completed"]);
        expect(result.browser).toBeDefined();
        if (hand) expect(result.result).toContain("host-only-title");
        source.invalidate(sessionId);
        await sync.promise;
        expect(
          sent.flatMap((n) =>
            "item" in n.params ? [sessionItem.parse(n.params.item).itemId] : [],
          ),
        ).toEqual([id]);
        sync = Promise.withResolvers<void>();
        s.write([{ runId, type: "tool_result", result: { ...result, id, uiVisibility } }]);
        expect(order()).toEqual(["tool_use_start", "background_agent_completed", "tool_result"]);
        source.invalidate(sessionId);
        await sync.promise;
        const row = everyItem(r.pages, { sessionId }).find((row) => row.itemId === id);
        if (!row) throw Error("missing browser row");
        expect(row).toMatchObject({
          type: "toolCall",
          status: "completed",
          browser: hand
            ? { takeover: { state: "returned" } }
            : { downloads: [{ state: "completed" }] },
        });
        const updates = sent
          .flatMap((n) => ("item" in n.params ? [sessionItem.parse(n.params.item)] : []))
          .filter((i) => i.itemId === id);
        expect(updates.at(-1)).toEqual(row);
        expect(updates.filter((i) => i.status === "completed")).toEqual([row]);
        const address = { sessionId, hostId: HOST, turnId: runId, itemIds: [id] };
        const detail = readSessionHistoryItems(r.index, h.root, address, context);
        expect(detail).toMatchObject({ status: "ok", result: { data: [row] } });
        if (hand) {
          const range = readSessionHistoryItems(
            r.index,
            h.root,
            { ...address, range: { field: "result", offset: 0, length: 128 } },
            context,
          );
          expect(range).toMatchObject({ status: "ok", result: { range: { status: "missing" } } });
        }
        for (const value of ["host-only-title", "private.fixture.invalid"])
          expect(JSON.stringify([sent, row])).not.toContain(value);
        live.close();
        worker.close();
        r.index.close();
        unlinkSync(join(h.v2, SESSION_HISTORY_FILE));
        expect(everyItem(reader(h).pages, { sessionId }).find((i) => i.itemId === id)).toEqual(row);
      } finally {
        await server.close();
        client.close();
        live.close();
        worker.close();
        backgroundJobRegistry.dropForSession(sessionId);
        notificationQueue.reset(sessionId);
      }
    },
  );

test("terminal fact in a retired journal segment survives an incremental checkpoint and an archive rebuild", () => {
  const h = home(),
    sessionId = "retired-browser",
    s = session(h, sessionId);
  s.write([started(runId), user(runId, "start"), finish]);
  const r = reader(h);
  function project() {
    const projected = r.index.project(sessionId);
    if (projected.status !== "ok") throw Error(projected.status);
    return projected;
  }
  let head = project();
  // Cross the real output retirement floor without changing retention limits.
  const bulk = { runId, type: "text_delta", text: "a".repeat(11_000_000) };
  for (let n = 0; n < 30 && head.floor.sequence < 3; n++) {
    s.write([bulk]);
    head = project();
  }
  expect(head.floor.sequence).toBeGreaterThanOrEqual(3);
  s.write([frame("later", transfer("running"))]);
  const list = (view: typeof r) =>
    everyItem(view.pages, { sessionId }).find((i) => i.itemId === "later");
  const row = list(r);
  expect(row).toMatchObject({ browser: transfer("completed") });
  r.index.close();
  expect(restoreOutputHistoryArchive(h.root, sessionId, () => {}).status).toBe("ok");
  unlinkSync(join(h.v2, SESSION_HISTORY_FILE));
  expect(list(reader(h))).toEqual(row);
});
