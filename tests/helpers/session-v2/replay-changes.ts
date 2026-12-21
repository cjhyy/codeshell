import { expect } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import { SessionHistoryPages } from "../../../packages/host/src/services/session-history-pages.js";
import { cursorPosition, expectProjection, withHistoryIndex } from "./projection-check.js";
import { foldLive, normalize, type ReplayCase } from "./replay-cases.js";
import { readJournal } from "./replay-journal.js";
import { recover, ReplayClient } from "./replay-recovery.js";

import { replayLive } from "./replay-live.js";

/** The recorded and derived inputs also run through the production journal
 * and changes reader. Fragmented records advance by physical sequence. */
export async function replayChanges(dir: string, sample: ReplayCase) {
  const root = join(dir, "changes-log");
  const database = join(dir, "changes-index");
  mkdirSync(root);
  const stream = await replayLive(database, root, sample);
  const { sessionId } = sample;
  const source = sample.frames;
  const records = readJournal(root, sessionId);
  expect(records).toHaveLength(source.length);
  const frames = records.map(({ event, sequence }, i) => ({
    ...source[i]!,
    event,
    ordinal: sequence,
  }));
  const disk = { ...sample, frames };
  const live = foldLive(disk);
  const head = cursorPosition(records.at(-1)!.cursor);
  const project = (rebuilt: boolean) =>
    withHistoryIndex(database, root, (index, db) => {
      const { result, view } = expectProjection(index, db, live, head);
      const pages = new SessionHistoryPages(index);
      const authority = { hostId: "host", access: "reader" };
      const read = (since: number | string, limit: number) => {
        const page = pages.changes(
          { hostId: authority.hostId, sessionId, incarnation: result.incarnation, since, limit },
          authority,
        );
        if (page.status !== "ok") throw Error(page.status);
        expect(page.bytes).toBe(Buffer.byteLength(JSON.stringify(page.result)));
        return sessionV3["session-v2/sessions/changes"].result.parse(page.result);
      };
      for (const cut of rebuilt ? [0] : [0, Math.floor(frames.length / 2), frames.length - 1]) {
        const reader = ReplayClient.prefix(
          foldLive(disk, cut).snapshot,
          frames[cut - 1]?.ordinal ?? 0,
        );
        const round = recover(reader, read, {
          limit: rebuilt ? 3 : 1,
          deliver: (n) => (n === 0 ? "drop" : n === 1 ? "twice" : "apply"),
        });
        expect(round.requests).toBe(round.pages + 1);
        expect(reader.watermark).toBe(head.sequence);
        expect(normalize(reader.view())).toEqual(normalize(view));
        expect(recover(reader, read, { limit: 1 }).entries).toBe(0);
      }
      return { incarnation: result.incarnation, view };
    });
  const original = project(false);
  expect(stream.watermark).toBe(head.sequence);
  expect(normalize(stream.view())).toEqual(normalize(original.view));
  rmSync(database, { recursive: true });
  expect(project(true)).toEqual(original);
}
