/** Build one disposable transcript of public v3 replies for both JS engines.
 * Reuse §9.1 sources, but pause after one event, not the writer's first batch
 * (some recordings fit entirely in that batch). The directory row and empty
 * waiter set are fixtures. No live model or UI is involved. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  sessionV3,
  sessionV3Notifications,
  sessionHostInitialize,
  redactEventForJournal,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionManager } from "../../../packages/core/src/session/session-manager.js";
import { SessionOutputJournal } from "../../../packages/core/src/session/output-journal.js";
import type { StreamEvent } from "../../../packages/core/src/types.js";
import { publishedHead } from "../../../packages/host/src/services/session-directory-activity.js";
import { createSessionHistoryWorker } from "../../../packages/host/src/services/session-history-worker.js";
import { readLiveChanges } from "../../../packages/host/src/services/session-live-read.js";
import {
  SessionLiveConnection,
  SessionLiveSource,
} from "../../../packages/host/src/services/session-live-subscriptions.js";
import { replayMatrix } from "../session-v2/projection-cases.js";
import type { ReplayCase } from "../session-v2/replay-cases.js";

async function capture(dir: string, sample: ReplayCase) {
  const { sessionId, frames } = sample;
  const root = join(dir, "sessions"),
    hostId = "host",
    address = { hostId, sessionId };
  mkdirSync(root, { recursive: true });
  const manager = new SessionManager(root),
    session = manager.create(root, "replay-model", "openai", sessionId);
  let writer: SessionOutputJournal | undefined, owner: string | undefined;
  function publish(from: number, to: number) {
    for (const frame of frames.slice(from, to)) {
      const event = redactEventForJournal(frame.event as StreamEvent);
      if (!writer || event.runId !== owner) {
        owner = event.runId;
        if (owner !== undefined) manager.startSessionRun(session.state, owner);
        writer = new SessionOutputJournal(root, sessionId, owner ?? { kind: "host", id: "replay" });
      }
      writer.append(event);
    }
  }
  publish(0, 1);
  const head = publishedHead(root, sessionId);
  if ("status" in head) throw Error(head.status);
  const context = { ...address, access: "test", expectedCoverageIdentity: head.coverage };
  const worker = createSessionHistoryWorker(join(dir, "index"), root);
  const open = () => {
    const reply = worker.read({
      read: "sessions/open",
      params: { ...address, initialTurnsPage: { itemsView: "full", limit: 10 } },
      context: {
        ...context,
        session: {
          ...address,
          projectId: "p",
          kind: "work",
          source: { runtime: "native", origin: "unknown" },
          title: "sample",
          titleSource: "custom",
          createdAt: 0,
          lastActivityAt: 0,
          runState: "idle",
          settings: {},
          effective: {},
          pendingQuestions: 0,
          pendingApprovals: 0,
        },
        pending: { questions: [], approvals: [] },
      },
    });
    if (reply.status !== "ok") throw Error(reply.status);
    return sessionV3["session-v2/sessions/open"].result.parse(reply.result);
  };
  const subscription = async (since: number) => {
    const events: object[] = [];
    const sub = new SessionLiveConnection({
      source: new SessionLiveSource(),
      read: (params) =>
        readLiveChanges(params, {
          context,
          read: async (cmd) => worker.read(cmd),
          assertCurrent() {},
        }),
      send({ method, params }) {
        events.push({ method, params: sessionV3Notifications[method].parse(params) });
        return true;
      },
    });
    try {
      const answer = await sub.request("session-v2/sessions/subscribe", {
        ...address,
        incarnation: head.incarnation,
        since,
        view: "full",
      });
      if ("error" in answer) throw Error(answer.error.message);
      answer.delivered();
      return { reply: answer.result, events };
    } finally {
      sub.close();
    }
  };
  const changes = (from: number) => {
    let since: number | string = from;
    const pages: SessionV3Result<"session-v2/sessions/changes">[] = [];
    do {
      const answer = worker.read({
        read: "sessions/changes",
        params: { ...address, incarnation: head.incarnation, since, limit: 1 },
        context,
      });
      if (answer.status !== "ok") throw Error(answer.status);
      const page = sessionV3["session-v2/sessions/changes"].result.parse(answer.result);
      if (page.reset) throw Error("unexpected reset");
      pages.push(page);
      since = page.next;
    } while (typeof since === "string");
    return pages;
  };
  try {
    const initial = open(),
      mid = Math.max(2, Math.floor(frames.length / 2));
    publish(1, mid);
    const partial = await subscription(initial.watermark);
    publish(mid, frames.length);
    const final = open();
    if (final.backwardsCursor || final.turns.some((t) => t.itemsView !== "full"))
      throw Error("incomplete reference");
    const pages = changes(initial.watermark);
    const removed = changes(0).flatMap((p) => (p.reset ? [] : p.removed));
    const items = final.turns.flatMap((t) => t.items ?? []);
    for (const item of items) {
      if (item.type !== "subAgent") continue;
      let cursor: string | undefined;
      do {
        const children = worker.read({
          read: "items/list",
          context,
          params: { ...address, turnId: item.turnId, parentItemId: item.itemId, cursor },
        });
        if (children.status !== "ok") throw Error(children.status);
        items.push(...children.result.data);
        cursor = children.result.nextCursor;
      } while (cursor);
    }
    const expected = {
      watermark: final.watermark,
      items,
      removed,
      turns: final.turns.map(({ items, itemsView, ...t }) => t),
    };
    return {
      name: sample.name,
      frames: frames.length,
      origins: frames.map((frame) => frame.origin),
      initial,
      partial,
      pages,
      online: await subscription(initial.watermark),
      rejoined: await subscription(final.watermark),
      expected,
    };
  } finally {
    worker.close();
  }
}
const matrix = replayMatrix(),
  temp = mkdtempSync(join(tmpdir(), "session-client-"));
try {
  const entries: Awaited<ReturnType<typeof capture>>[] = [];
  for (const [i, sample] of matrix.cases.entries())
    entries.push(await capture(join(temp, String(i)), sample));
  const hello = sessionHostInitialize(
    3,
    "host",
    {},
    ["session-v2/sessions/open", "session-v2/sessions/changes"],
    undefined,
    true,
  );
  writeFileSync(
    process.argv[2]!,
    JSON.stringify({
      hello,
      recorded: matrix.recorded.length,
      scenarios: Object.keys(matrix.scenarios).length,
      derived: matrix.inputs.length - matrix.recorded.length,
      entries,
    }),
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
