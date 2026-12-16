/** Room ingress and detail checks at the test index boundary (§13.6). */
import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sessionV3 } from "../../../packages/core/src/protocol/session-v2.js";
import type { SessionItem } from "../../../packages/core/src/protocol/session-v3-items.js";
import { foldLive, normalize } from "./replay-cases.js";
import { ReplayIndex } from "./replay-index.js";
import {
  carried,
  readJournal,
  rebuildIndex,
  writeArchive,
  writeJournal,
  type JournalFrame,
} from "./replay-journal.js";
import { roomOutput } from "./scenarios.js";
import type { Scenario } from "./scenario-source.js";

/** Test-only full range from the actual published event, never from the fixture body. */
function detail(item: SessionItem, journal: JournalFrame[], path?: string) {
  const read = sessionV3["session-v2/items/read"];
  const { range } = read.params.parse({
    hostId: "fixture",
    sessionId: "replay-session",
    turnId: item.turnId,
    itemIds: [item.itemId],
    range: { field: path ? "diff" : "result", path, offset: 0, length: 256 * 1024 },
  });
  const { event } = journal[item.updatedOrdinal - 1]!;
  let text: string | undefined;
  if (event.type === "turn_diff" && item.type === "fileChange" && event.turnId === item.turnId)
    text = event.files.find((file) => file.path === range!.path)?.diff;
  if (
    event.type === "tool_result" &&
    item.type === "toolCall" &&
    event.result.id === item.toolCallId
  )
    text = event.result.result;
  return read.result.parse({
    data: [item],
    missing: [],
    range:
      text === undefined
        ? { status: "withheld" in item && item.withheld ? "withheld" : "missing" }
        : {
            status: "ok",
            field: range!.field,
            text,
            offset: 0,
            totalLength: Buffer.byteLength(text),
            end: true,
          },
  });
}

function longResult({ sample, trigger: { after } }: Scenario, dir: string) {
  const { sessionId } = sample;
  writeJournal(dir, sample);
  const journal = readJournal(dir, sessionId);
  expect(journal[after]!.sequence - journal[after - 1]!.sequence).toBeGreaterThan(1);
  const index = ReplayIndex.open(join(dir, "long.sqlite"));
  try {
    const inputs = carried(sample, journal);
    index.project(sessionId, inputs.slice(0, after));
    expect(index.snapshot(sessionId).items.id2!.id4!.status).toBe("inProgress");
    index.project(sessionId, inputs.slice(after));
    const tool = index.snapshot(sessionId).items.id2!.id4!;
    expect(tool).toMatchObject({
      status: "completed",
      source: { channel: "roomAgent" },
      result: { text: "a".repeat(65535), truncated: true, totalLength: 65542 },
    });
    expect(detail(tool, journal).range).toEqual({
      status: "ok",
      field: "result",
      text: roomOutput,
      offset: 0,
      totalLength: 65542,
      end: true,
    });
    expect(index.view(sessionId).turns[0]!.summary.some((i) => i.itemId === "id4")).toBe(false);
  } finally {
    index.close();
  }
}

function fileDiff({ sample, trigger: { after } }: Scenario, dir: string) {
  writeJournal(dir, sample);
  const index = ReplayIndex.open(join(dir, "files.sqlite"));
  try {
    const { journal } = rebuildIndex(index, sample, dir);
    const turn = index.view(sample.sessionId).turns[0]!;
    const change = turn.items.find((i) => i.type === "fileChange" && i.scope === "turn")!;
    expect(change).toMatchObject({
      ordinal: after + 1,
      source: { channel: "roomAgent" },
      files: [
        { path: "sample/id15.ts", status: "modified", diff: { text: "Example diff" } },
        { path: "sample/second.ts", status: "added", diff: { text: "+second" } },
      ],
    });
    expect(turn.stats.changedFiles).toEqual({
      count: 2,
      added: 1,
      removed: 0,
      names: ["sample/id15.ts", "sample/second.ts"],
    });
    expect(turn.stats.operations).toBe(1);
    expect(turn.summary.some((i) => i.type === "fileChange")).toBe(false);
    expect(detail(change, journal, "sample/id15.ts").range).toMatchObject({
      status: "ok",
      text: "Example diff",
    });
    expect(detail(change, journal, "sample/second.ts").range).toMatchObject({
      status: "ok",
      text: "+second",
    });
    expect(detail(change, journal, "absent").range).toEqual({ status: "missing" });
  } finally {
    index.close();
  }
}

function withheld({ sample, trigger: { after } }: Scenario, dir: string) {
  // A synthetic producer-only value. Neither edits nor the exported inputs contain it.
  const sentinel = "EXAMPLE_PRIVATE_ROOM_BODY";
  const { sessionId } = sample;
  let injections = 0;
  let position = 0;
  writeJournal(dir, sample, (event) => {
    if (position++ !== after) return event;
    if (event.type !== "tool_result" || !event.result.withheld)
      throw new Error("Wrong filter target");
    injections++;
    return {
      ...event,
      result: {
        ...event.result,
        result: sentinel,
        error: sentinel,
        displayResult: sentinel,
        transcriptResult: sentinel,
        contentBlocks: [{ type: "text", text: sentinel }],
      },
    };
  });
  expect(injections).toBe(1);
  const bytes = readFileSync(join(dir, sessionId, "output-journal.jsonl"));
  expect(bytes.includes(Buffer.from('"withheld":true'))).toBe(true);
  expect(bytes.includes(Buffer.from(sentinel))).toBe(false);
  const journal = readJournal(dir, sessionId);
  const inputs = carried(sample, journal);
  expect(journal[after]!.event).toMatchObject({
    type: "tool_result",
    result: { id: "id4", withheld: true },
  });
  const archive = join(dir, "archive.jsonl");
  writeArchive(archive, sample, journal, after + 1);
  expect(readFileSync(archive, "utf8")).not.toContain(sentinel);
  const index = ReplayIndex.open(join(dir, "public.sqlite"));
  try {
    rebuildIndex(index, sample, dir, archive);
    const live = foldLive(sample);
    const view = index.view(sessionId);
    const list = sessionV3["session-v2/items/list"].result.parse(
      index.itemsPage(sessionId, undefined, undefined, 50),
    );
    const changes = sessionV3["session-v2/sessions/changes"].result.parse(
      index.changes(sessionId, 0, 50),
    );
    const item = list.data.find((i) => i.itemId === "id4")!;
    expect(item).toMatchObject({
      type: "toolCall",
      status: "completed",
      withheld: true,
      source: { channel: "roomAgent" },
    });
    expect(item).not.toHaveProperty("result");
    expect(item).not.toHaveProperty("error");
    const read = detail(item, journal);
    expect(read.range).toEqual({ status: "withheld" });
    expect(normalize(view)).toEqual(normalize(live.view));
    for (const surface of [sample, journal, inputs, live, view, list, changes, read])
      expect(JSON.stringify(surface)).not.toContain(sentinel);
  } finally {
    index.close();
  }
}

export const roomChecks = {
  "room-long": longResult,
  "room-diff": fileDiff,
  "room-withheld": withheld,
};
