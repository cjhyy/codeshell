import { publishedHead } from "./session-directory-activity.js";
import { sessionHistoryReply } from "./session-history-reply.js";
import { afterEach, expect, test } from "bun:test";
import { readFileSync, unlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import {
  cleanupHistoryFixtures,
  context,
  everyItem,
  home,
  HOST,
  MiB,
  openPage,
  reader,
  session,
  started,
  user,
} from "./session-history-pages.fixture.js";
import { readSessionHistoryItems } from "./session-history-read.js";
import { SESSION_HISTORY_FILE } from "./session-history-store.js";

afterEach(cleanupHistoryFixtures);
const sessionId = "pictures",
  runId = "first",
  id = "same",
  toolName = "view_image";
const pixels = [
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAHUlEQVR4AWTIsQkAAADCsOL/P+sqWugSGdyL6SAAAAD//7Xpw9QAAAAGSURBVAMAU7oH/8VQya4AAAAASUVORK5CYII=",
  "iVBORw0KGgoAAAANSUhEUgAAAAUAAAADCAYAAABbNsX4AAAAHklEQVR4AWzIsQ0AAAzCsKj//0yZgUhZfCDlRqqJDwAA///DwSzXAAAABklEQVQDAAJWCf1mlMQPAAAAAElFTkSuQmCC",
];
const block = (data: string) => ({
  type: "image",
  source: { type: "base64", media_type: "image/png", data },
});
const start = { type: "tool_use_start", runId, toolCall: { id, toolName, args: {} } };
const image = (n: number, extra: object = {}, scope: object = {}) => ({
  type: "tool_result",
  runId,
  ...scope,
  result: {
    id,
    toolName,
    result: "sample",
    contentBlocks: [
      { type: "text", text: "caption" },
      block(pixels[n]!),
      { type: "text", text: "another" },
      block(pixels[1 - n]!),
    ],
    ...extra,
  },
});
const address = { sessionId, hostId: HOST };
function fixture() {
  const h = home(),
    s = session(h, sessionId);
  let r = reader(h);
  s.write([started(runId), user(runId, "sample")]);
  function project() {
    const p = r.index.project(sessionId);
    if (p.status !== "ok") throw Error(p.status);
    return p;
  }
  function read(
    itemId = id,
    turnId = runId,
    index = 0,
    version?: number,
    extra: object = {},
    envelope = 1024,
  ) {
    const updatedOrdinal =
      version ??
      r.db.get<{ updatedOrdinal: number }>(
        "SELECT updatedOrdinal FROM items WHERE turnId=? AND itemId=?",
        [turnId, itemId],
      )?.updatedOrdinal ??
      1;
    const reply = readSessionHistoryItems(
      r.index,
      h.root,
      {
        ...address,
        turnId,
        itemIds: [itemId],
        range: {
          field: "image",
          imageIndex: index,
          updatedOrdinal,
          offset: 0,
          length: 262144,
          ...extra,
        },
      },
      { ...context, historyEnvelopeBytes: envelope },
    );
    if (reply.status !== "ok") return { status: reply.status };
    expect(reply.bytes + envelope).toBeLessThanOrEqual(MiB);
    return sessionV3["session-v2/items/read"].result.parse(reply.result).range!;
  }
  return {
    s,
    read,
    project,
    get r() {
      return r;
    },
    h,
    rebuild() {
      r.index.close();
      unlinkSync(join(h.v2, SESSION_HISTORY_FILE));
      r = reader(h);
      project();
    },
  };
}

test("the published result, changes and rebuilt SQLite expose only ordered descriptors", () => {
  const f = fixture(),
    before = openPage(f.r.pages, sessionId);
  f.s.write([start, image(0), image(1)]);
  const opened = openPage(f.r.pages, sessionId, { itemsView: "full" });
  const items = everyItem(f.r.pages, { sessionId, turnId: runId });
  const changes = f.r.pages.changes(
    { ...address, since: before.watermark, incarnation: before.incarnation },
    context,
  );
  const basic = readSessionHistoryItems(
    f.r.index,
    f.h.root,
    { ...address, turnId: runId, itemIds: [id] },
    context,
  );
  const item = items.find((i) => i.itemId === id)!;
  expect(changes).toMatchObject({ status: "ok", result: { items: [item] } });
  expect(basic).toMatchObject({ status: "ok", result: { data: [item] } });
  expect(item).toMatchObject({
    images: pixels.map((data) => ({ mediaType: "image/png", totalLength: data.length })),
  });
  const projected = JSON.stringify([
    opened,
    items,
    changes,
    basic,
    f.r.db.all("SELECT * FROM items"),
    f.r.db.all("SELECT * FROM projection_state"),
  ]);
  for (const data of pixels) {
    expect(readFileSync(f.s.journal, "utf8")).toContain(data);
    expect(projected).not.toContain(data);
  }
  for (let n = 0; n < 2; n++) {
    expect(f.read()).toMatchObject({ status: "ok", text: pixels[0] });
    expect(f.read(id, runId, 1, undefined, { offset: 9, length: 5 })).toMatchObject({
      status: "ok",
      text: pixels[1]!.slice(9, 14),
      end: false,
    });
    expect(f.read(id, runId, 2)).toEqual({ status: "missing" });
    expect(f.read(id, runId, 0, item.updatedOrdinal - 1)).toEqual({ status: "invalid" });
    expect(f.read(id, runId, 0, undefined, { offset: 999 })).toEqual({ status: "invalid" });
    expect(f.read(id, runId, 0, undefined, {}, MiB - 10)).toEqual({ status: "tooLarge" });
    if (!n) f.rebuild();
  }
});

test("agent and turn scopes survive identical ids, a cross-turn child and a missing launch", () => {
  const f = fixture();
  const agent = (agentId: string) => ({
    type: "agent_start",
    agentId,
    description: "child",
    runId,
  });
  f.s.write([
    agent("a"),
    agent("b"),
    start,
    { ...start, agentId: "a" },
    image(0),
    image(1, {}, { agentId: "b" }),
    started("other"),
    image(1, {}, { runId: "other" }),
    image(0, {}, { runId: "other", agentId: "a" }),
  ]);
  f.project();
  for (let n = 0; n < 2; n++) {
    for (const [key, turn, pixel] of [
      [id, runId, 0],
      [id, "other", 1],
      ["a:same", runId, 0],
      ["b:same", runId, 1],
    ] as const)
      expect(f.read(key, turn)).toMatchObject({ status: "ok", text: pixels[pixel] });
    expect(f.read("a:same", "other")).toEqual({ status: "missing" });
    if (!n) f.rebuild();
  }
});

test("redaction, withdrawal and replacement remove the private selector", () => {
  const f = fixture();
  f.s.write([
    image(1, { id: "hidden", uiVisibility: "hidden" }),
    image(0, { id: "private", sensitive: true }),
    image(0, { id: "held", withheld: true }),
    start,
    { type: "tombstone", runId, messageId: id },
    image(1),
  ]);
  f.project();
  for (const key of ["private", "held"]) expect(f.read(key)).toEqual({ status: "withheld" });
  for (const key of ["hidden", id]) expect(f.read(key)).toEqual({ status: "missing" });
  f.s.write([start, image(0)]);
  f.project();
  expect(f.read()).toMatchObject({ status: "ok", text: pixels[0] });
  f.s.write([
    {
      type: "background_work_started",
      workKind: "shell",
      workId: "work",
      toolCallId: id,
      background: true,
      runId,
    },
  ]);
  f.project();
  expect(f.read()).toEqual({ status: "missing" });
  for (const { detailFrom, json } of f.r.db.all<{ detailFrom: string; json: string }>(
    "SELECT detailFrom,json FROM items",
  )) {
    expect(JSON.parse(detailFrom)?.sources?.image).toBeUndefined();
    expect(JSON.parse(json).images).toBeUndefined();
  }
});

test("an unpublished suffix cannot replace a result and corrupt source bytes fail closed", () => {
  const f = fixture();
  f.s.write([image(0)]);
  f.project();
  const bytes = readFileSync(f.s.journal);
  appendFileSync(f.s.journal, JSON.stringify(image(1)) + "\n");
  expect(f.read()).toMatchObject({ status: "ok", text: pixels[0] });
  const at = bytes.indexOf(pixels[1]!);
  expect(at).toBeGreaterThan(0);
  bytes[at] = 65;
  writeFileSync(f.s.journal, bytes);
  expect(f.read()).toEqual({ status: "sourceFailed" });
});

test("rotation archives descriptors only; a retained result still works across the floor", () => {
  const f = fixture();
  f.s.write([image(0, { id: "old" }), start]);
  const before = f.project();
  for (let n = 0; n < 24 && f.project().floor.sequence < before.watermark; n++)
    f.s.write([{ runId, type: "session_title", title: "x".repeat(11000000) }]);
  expect(f.project().floor.sequence).toBeGreaterThanOrEqual(before.watermark);
  const archive = readFileSync(join(f.s.directory, "history-archive.jsonl"), "utf8");
  for (const body of pixels) expect(archive).not.toContain(body);
  f.s.write([image(1)]);
  f.project();
  for (let n = 0; n < 2; n++) {
    expect(f.read("old")).toEqual({ status: "archived" });
    expect(f.read()).toMatchObject({ status: "ok", text: pixels[1] });
    if (!n) f.rebuild();
  }
});

test("a valid image reply cannot be delivered for another request or envelope", () => {
  const f = fixture();
  f.s.write([image(0)]);
  const p = f.project();
  const head = publishedHead(f.h.root, sessionId);
  if ("status" in head) throw Error(head.status);
  const trust = { ...context, sessionId, expectedCoverageIdentity: head.coverage };
  const range = {
    field: "image",
    imageIndex: 0,
    offset: 0,
    length: 8,
    updatedOrdinal: p.watermark,
  };
  const params = { ...address, turnId: runId, itemIds: [id], range };
  const command = { read: "items/read" as const, params, context: trust };
  const reply = readSessionHistoryItems(f.r.index, f.h.root, params, trust);
  if (reply.status !== "ok") throw Error(reply.status);
  expect(sessionHistoryReply(command, reply)).toEqual({ result: reply.result });
  for (const extra of [
    { range: undefined },
    { turnId: "other" },
    { itemIds: ["other"] },
    ...[{ updatedOrdinal: p.watermark + 1 }, { imageIndex: 1 }, { length: 7 }, { offset: 8 }].map(
      (r) => ({ range: { ...range, ...r } }),
    ),
  ])
    expect(
      sessionHistoryReply({ ...command, params: { ...params, ...extra } }, reply),
    ).toMatchObject({ error: { code: -32603 } });
  expect(sessionHistoryReply(command, { ...reply, bytes: 1 })).toMatchObject({
    error: { code: -32603 },
  });
});
