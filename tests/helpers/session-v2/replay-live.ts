import { expect } from "bun:test";
import { createFoldSnapshot, sessionV3Notifications } from "@cjhyy/code-shell-core/session-v2";
import { publishedHead } from "../../../packages/host/src/services/session-directory-activity.js";
import { createSessionHistoryWorker } from "../../../packages/host/src/services/session-history-worker.js";
import { readLiveChanges } from "../../../packages/host/src/services/session-live-read.js";
import {
  SessionLiveConnection,
  SessionLiveSource,
} from "../../../packages/host/src/services/session-live-subscriptions.js";
import { publishBatches } from "./replay-journal.js";
import { ReplayClient } from "./replay-recovery.js";
import type { ReplayCase } from "./replay-cases.js";

/** Drop part of a replay, reconnect from the last complete barrier and
 * publish the suffix while the replacement's response is still in flight. */
export async function replayLive(directory: string, root: string, sample: ReplayCase) {
  const reader = ReplayClient.prefix(createFoldSnapshot(), 0);
  const publications = publishBatches(root, sample);
  const first = publications.next();
  if (first.done) throw Error("Missing publication");
  const { sessionId } = sample;
  const head = publishedHead(root, sessionId);
  if ("status" in head) throw Error(head.status);
  const source = new SessionLiveSource();
  const worker = createSessionHistoryWorker(directory, root);
  const context = {
    hostId: "host",
    sessionId,
    access: "replay",
    expectedCoverageIdentity: head.coverage,
  };
  const input = { hostId: context.hostId, sessionId, incarnation: head.incarnation, since: 0 };
  const sub = "session-v2/sessions/subscribe";
  let target = head.watermark;
  const done = Promise.withResolvers<void>();
  const connect = (drop: boolean) => {
    let n = 0;
    const client = new SessionLiveConnection({
      source,
      read: (params) =>
        readLiveChanges(params, {
          context,
          read: async (command) => worker.read(command),
          assertCurrent() {},
        }),
      resync: () => done.reject(Error("Unexpected loss")),
      send({ method, params }) {
        const value = sessionV3Notifications[method].parse(params);
        expect(value.n).toBe(++n);
        if (drop && (n > 1 || "watermark" in value)) return true;
        if ("watermark" in value) {
          reader.watermark = value.watermark;
          if (reader.watermark === target) done.resolve();
        } else {
          reader.apply({
            reset: false,
            more: false,
            next: Number.MAX_SAFE_INTEGER,
            turns: "turn" in value ? [value.turn] : [],
            items: "item" in value ? [value.item] : [],
            removed:
              "itemIds" in value
                ? value.itemIds.map((itemId) => ({
                    turnId: value.turnId,
                    itemId,
                    removedOrdinal: value.removedOrdinal,
                  }))
                : [],
          });
        }
        return true;
      },
    });
    return client;
  };
  const lost = connect(true),
    live = connect(false);
  try {
    const partial = await lost.request(sub, input);
    if ("error" in partial) throw Error(partial.error.message);
    partial.delivered();
    lost.close();
    expect(reader.watermark).toBe(0);
    const reply = await live.request(sub, { ...input, since: reader.watermark });
    if ("error" in reply) throw Error(reply.error.message);
    for (const outputCursor of publications) {
      target = JSON.parse(Buffer.from(outputCursor, "base64url").toString("utf8")).sequence;
      source.publish(sessionId, { type: "output_checkpoint", outputCursor });
    }
    expect(reader.watermark).toBe(0);
    reply.delivered();
    await done.promise;
    return reader;
  } finally {
    lost.close();
    live.close();
    worker.close();
  }
}
