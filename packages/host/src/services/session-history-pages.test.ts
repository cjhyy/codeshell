import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import {
  listChildren,
  listTurns,
  sessionItemLimits as limits,
  summarizeTurn,
  type SessionItem,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionHistoryPages } from "./session-history-pages.js";
import { SESSION_HISTORY_FILE } from "./session-history-store.js";
import {
  cleanupHistoryFixtures,
  topLevelAcrossTurns,
  HOST,
  context,
  plain,
  MiB,
  home,
  session,
  reference,
  reader,
  entry,
  nothingPending,
  ok,
  turnsPage,
  itemsPage,
  openPage,
  everyTurn,
  everyItem,
  ids,
  started,
  user,
  say,
  call,
  result,
  done,
  blocks,
  run,
  plainTurn,
  RICH,
  richTurn,
  listsItems,
  expectedTurns,
  type ItemsParams,
  type TurnsParams,
} from "./session-history-pages.fixture.js";

afterEach(cleanupHistoryFixtures);

test("a steered summary preserves the ordered dialogue without expanding tool steps", () => {
  const h = home();
  const s = session(h, "steered");
  s.write([
    user("run", "first"),
    started("run"),
    say("run", "first reply"),
    call("run", "bash"),
    result("run", "bash", "detail"),
    { type: "steer_injected", runId: "run", text: "second", clientMessageId: "steer" },
    say("run", "second reply"),
    done("run", "second reply"),
  ]);
  const { pages } = reader(h);
  const turn = turnsPage(pages, { sessionId: s.id }).data[0]!;
  expect(turn.itemsView).toBe("summary");
  expect(turn.items?.map((i) => "text" in i && i.text.text)).toEqual([
    "first",
    "first reply",
    "second",
    "second reply",
  ]);
});

test("open returns the newest turns as summaries, the record as given, and the way further back", () => {
  const h = home();
  const s = session(h, "opened");
  for (let n = 0; n < 30; n++) s.write(plainTurn(n));
  s.write(richTurn());
  const { pages, index } = reader(h);
  const record = { ...entry(s.id), title: "界 title", pendingApprovals: 2 };
  const pending = {
    questions: [],
    approvals: [{ requestId: "approve-top", turnId: RICH, itemId: "approve-top" }],
  };
  const read = pages.open(
    { hostId: HOST, sessionId: s.id },
    { ...context, session: record, pending },
  );
  const opened = ok("session-v2/sessions/open", read);
  const snapshot = reference(h, s.id);
  const all = expectedTurns(snapshot, "summary");
  expect(all.length).toBe(31);
  expect(plain(opened.turns)).toEqual(all.slice(0, limits.turnsPageDefault));
  expect(opened.session).toEqual(record);
  expect(opened.pending).toEqual(pending);
  const projection = index.project(s.id);
  if (projection.status !== "ok") throw new Error(projection.status);
  expect(opened.watermark).toBe(projection.watermark);
  expect(opened.incarnation).toBe(projection.incarnation);

  // The sub-agent's waiting approval and the top-level error are in the running turn's summary.
  const rich = opened.turns[0]!;
  expect(rich.status).toBe("inProgress");
  const kinds = rich.items!.map((item) => [item.type, item.parentItemId ?? null, item.status]);
  expect(kinds).toContainEqual(["approval", "agent-a", "waiting"]);
  expect(kinds).toContainEqual(["approval", null, "waiting"]);
  expect(kinds).toContainEqual(["notice", null, "completed"]);
  expect(rich.items!.at(-1)).toMatchObject({
    type: "agentMessage",
    text: { text: "partial reply" },
  });
  expect(rich.items!.some((item) => item.type === "commandExecution")).toBe(false);

  // `backwardsCursor` continues in `turns/list` with the turn before the oldest one returned.
  const earlier = turnsPage(pages, {
    sessionId: s.id,
    cursor: opened.backwardsCursor!,
    limit: 100,
  });
  expect(plain(earlier.data)).toEqual(all.slice(limits.turnsPageDefault));
  expect(earlier.nextCursor).toBeUndefined();

  // A page that reaches the first turn has nowhere further back to point.
  const whole = openPage(pages, s.id, { limit: 100, itemsView: "notLoaded" });
  expect(plain(whole.turns)).toEqual(expectedTurns(snapshot, "notLoaded"));
  expect(whole.backwardsCursor).toBeUndefined();
  const exact = openPage(pages, s.id, { limit: 31 });
  expect(exact.turns.length).toBe(31);
  expect(exact.backwardsCursor).toBeUndefined();
  expect(openPage(pages, s.id, { limit: 30 }).backwardsCursor).toBeDefined();
});

test("open answers only for the registered Session it was asked about", () => {
  const h = home();
  const s = session(h, "addressed");
  s.write(plainTurn(0));
  const { pages, statements } = reader(h);
  const at = { ...context, session: entry(s.id), pending: nothingPending };
  const invalid = { status: "invalid", reason: "address" };
  expect<unknown>(pages.open({ hostId: "host-2", sessionId: s.id }, at)).toEqual(invalid);
  expect<unknown>(pages.open({ hostId: HOST, sessionId: "another" }, at)).toEqual(invalid);
  expect<unknown>(
    pages.open({ hostId: HOST, sessionId: s.id }, { ...at, hostId: "host-2" }),
  ).toEqual(invalid);
  expect<unknown>(pages.turns({ hostId: "host-2", sessionId: s.id }, context)).toEqual(invalid);
  expect<unknown>(pages.items({ hostId: "host-2", sessionId: s.id }, context)).toEqual(invalid);
  // Nothing was projected or read for a refused address.
  expect(statements).toEqual([]);
  expect<unknown>(pages.open({ hostId: HOST, sessionId: s.id }, at).status).toBe("ok");
});

test("parameters outside the v3 contract are refused before anything is read", () => {
  const h = home();
  const s = session(h, "params");
  s.write(plainTurn(0));
  const { pages, statements } = reader(h);
  const invalid = { status: "invalid", reason: "params" };
  const base = { hostId: HOST, sessionId: s.id };
  const at = { ...context, session: entry(s.id), pending: nothingPending };
  for (const bad of [
    { ...base, limit: 0 },
    { ...base, limit: limits.turnsPageMax + 1 },
    { ...base, sortDirection: "sideways" },
    { ...base, itemsView: "everything" },
    { ...base, cursor: "" },
    { ...base, cursor: "x".repeat(1025) },
    { ...base, extra: true },
    { hostId: HOST, sessionId: "../escape" },
    null,
  ])
    expect<unknown>(pages.turns(bad as any, context)).toEqual(invalid);
  for (const bad of [
    { ...base, limit: limits.itemsPageMax + 1 },
    { ...base, turnId: "" },
    { ...base, parentItemId: "x".repeat(513) },
    { ...base, deferOutput: "yes" },
    { ...base, sortDirection: "desc" },
  ])
    expect<unknown>(pages.items(bad as any, context)).toEqual(invalid);
  for (const bad of [
    { ...base, initialTurnsPage: { limit: 101 } },
    { ...base, cursor: "anything" },
  ])
    expect<unknown>(pages.open(bad as any, at)).toEqual(invalid);
  expect(statements).toEqual([]);
});

test("an empty Session is reported as empty and a failed source never answers from old rows", () => {
  const h = home();
  const s = session(h, "sourced");
  const { pages } = reader(h);
  const at = { ...context, session: entry(s.id), pending: nothingPending };
  const base = { hostId: HOST, sessionId: s.id };
  // Registered, nothing published: the directory layer decides what an empty Session shows.
  expect<unknown>(pages.open(base, at)).toEqual({ status: "empty" });
  expect<unknown>(pages.turns(base, context)).toEqual({ status: "empty" });
  expect<unknown>(pages.items(base, context)).toEqual({ status: "empty" });

  s.write(plainTurn(0));
  s.write(plainTurn(1));
  const first = turnsPage(pages, { sessionId: s.id, limit: 1 });
  expect(first.data.length).toBe(1);
  const intact = fs.readFileSync(s.journal);
  s.write(plainTurn(2));
  const grown = fs.readFileSync(s.journal);
  const damaged = Buffer.from(grown);
  damaged[intact.length + 40] ^= 1;
  fs.writeFileSync(s.journal, damaged);
  // Only the cause: no rows, no path, no internal reason.
  const failed = { status: "sourceFailed", cause: "damaged" };
  expect<unknown>(pages.open(base, at)).toEqual(failed);
  expect<unknown>(pages.turns(base, context)).toEqual(failed);
  expect<unknown>(pages.turns({ ...base, cursor: first.nextCursor }, context)).toEqual(failed);
  expect<unknown>(pages.items(base, context)).toEqual(failed);
  fs.writeFileSync(s.journal, grown);
  expect(turnsPage(pages, { sessionId: s.id, cursor: first.nextCursor! }).data.length).toBe(1);
  expect(turnsPage(pages, { sessionId: s.id }).data.length).toBe(3);

  const unknown = { hostId: HOST, sessionId: "never-created" };
  expect<unknown>(pages.turns(unknown, context)).toEqual({
    status: "sourceFailed",
    cause: "unavailable",
  });
});

test("turns page in both directions without repeating or skipping, whatever the page length", () => {
  const h = home();
  const s = session(h, "turns");
  for (let n = 0; n < 23; n++) s.write(plainTurn(n));
  const { pages } = reader(h);
  const snapshot = reference(h, s.id);
  for (const view of ["notLoaded", "summary", "full"] as const) {
    const descending = expectedTurns(snapshot, view, "desc");
    const ascending = expectedTurns(snapshot, view, "asc");
    // No cursor and no direction: newest first, a summary of each.
    const defaults = turnsPage(pages, { sessionId: s.id, itemsView: view });
    expect(plain(defaults.data)).toEqual(descending);
    expect(defaults.nextCursor).toBeUndefined();
    for (const limit of [1, 4, 23, 24]) {
      const down = everyTurn(pages, { sessionId: s.id, itemsView: view, limit });
      expect(plain(down)).toEqual(descending);
      const up = everyTurn(pages, {
        sessionId: s.id,
        itemsView: view,
        limit,
        sortDirection: "asc",
      });
      expect(plain(up)).toEqual(ascending);
    }
    // The page length changes between requests; the position does not.
    const lengths = [3, 1, 7, 2, 100];
    const mixed = everyTurn(pages, { sessionId: s.id, itemsView: view }, (page) => lengths[page]);
    expect(plain(mixed)).toEqual(descending);
  }
  expect(turnsPage(pages, { sessionId: s.id }).data[0]!.itemsView).toBe("summary");
});

test("a turn cursor carries its direction; backwards reads the other way from the first row", () => {
  const h = home();
  const s = session(h, "directions");
  for (let n = 0; n < 12; n++) s.write(plainTurn(n));
  const { pages } = reader(h);
  const order = listTurns(reference(h, s.id)).map((turn) => turn.turnId);
  const list = (params: Partial<TurnsParams>) => {
    const page = turnsPage(pages, { sessionId: s.id, itemsView: "notLoaded", ...params });
    return { ...page, turnIds: page.data.map((turn) => turn.turnId) };
  };
  const first = list({ limit: 4 });
  expect(first.turnIds).toEqual(order.slice(8).reverse());
  const second = list({ limit: 4, cursor: first.nextCursor });
  expect(second.turnIds).toEqual(order.slice(4, 8).reverse());
  // Stating the cursor's own direction is allowed; another one is not.
  expect(list({ limit: 4, cursor: first.nextCursor, sortDirection: "desc" }).turnIds).toEqual(
    second.turnIds,
  );
  const refused = pages.turns(
    { hostId: HOST, sessionId: s.id, cursor: first.nextCursor, sortDirection: "asc" },
    context,
  );
  expect(refused).toEqual({ status: "invalid", reason: "direction" });

  // From the first row of the second page towards newer turns, that row included.
  const back = list({ limit: 3, cursor: second.backwardsCursor });
  expect(back.turnIds).toEqual(order.slice(7, 10));
  expect(list({ cursor: second.backwardsCursor, sortDirection: "asc" }).turnIds).toEqual(
    order.slice(7),
  );
  const reversed = pages.turns(
    { hostId: HOST, sessionId: s.id, cursor: second.backwardsCursor, sortDirection: "desc" },
    context,
  );
  expect(reversed).toEqual({ status: "invalid", reason: "direction" });
  // Its own cursors continue upwards without the last row, and point back down with the first.
  const onward = list({ limit: 3, cursor: back.nextCursor });
  expect(onward.turnIds).toEqual(order.slice(10));
  expect(onward.nextCursor).toBeUndefined();
  expect(list({ limit: 2, cursor: back.backwardsCursor }).turnIds).toEqual(
    order.slice(6, 8).reverse(),
  );

  // The newest boundary sees turns appended later.
  const newest = list({ limit: 1 });
  s.write(plainTurn(12));
  s.write(plainTurn(13));
  expect(list({ cursor: newest.backwardsCursor }).turnIds).toEqual([order[11]!, run(12), run(13)]);
  // An older page is where it was.
  expect(list({ limit: 4, cursor: first.nextCursor }).turnIds).toEqual(second.turnIds);
});

test("the three turn views read only what they return", () => {
  const h = home();
  const s = session(h, "views");
  s.write(plainTurn(0));
  s.write(richTurn());
  const { pages, statements } = reader(h);
  const snapshot = reference(h, s.id);
  expect(listChildren(snapshot, RICH, "agent-a").length).toBeGreaterThanOrEqual(3);
  const read = (itemsView: "notLoaded" | "summary" | "full") => {
    turnsPage(pages, { sessionId: s.id, limit: 1 }); // projected, so only reads are recorded next
    statements.length = 0;
    const page = turnsPage(pages, { sessionId: s.id, itemsView });
    expect(plain(page.data)).toEqual(expectedTurns(snapshot, itemsView));
    return statements.filter(({ sql }) => sql.includes("FROM items"));
  };
  // `notLoaded` never touches an item.
  expect(read("notLoaded")).toEqual([]);

  // `full` is every top-level item and no child.
  const full = read("full");
  expect(full.some(listsItems)).toBe(true);
  const rich = turnsPage(pages, { sessionId: s.id, itemsView: "full" }).data[0]!;
  expect(rich.items!.every((item) => item.parentItemId === undefined)).toBe(true);
  expect(rich.items!.map((item) => item.type)).toContain("commandExecution");

  // `summary` asks for its few candidates and never lists the turn.
  const summary = read("summary");
  const bodies = summary.filter(({ sql }) => sql.includes(" json FROM items"));
  const returned = summarizeTurn(snapshot, RICH).length + summarizeTurn(snapshot, run(0)).length;
  // The one sub-agent is read for its task and state; no other body is.
  const agents = snapshot.turns[RICH]!.stats.subAgents;
  expect(agents).toBe(1);
  expect(bodies.length).toBe(returned + agents);
  expect(summary.some(listsItems)).toBe(false);
});

test("items list in display order: one turn, one parent, or every turn's top level", () => {
  const h = home();
  const s = session(h, "items");
  s.write(plainTurn(0));
  s.write(richTurn());
  s.write([started(run(2)), blocks(run(2), "message", 12), done(run(2))]);
  s.write(plainTurn(3));
  const { pages } = reader(h);
  const snapshot = reference(h, s.id);
  const turns = listTurns(snapshot);
  const top = topLevelAcrossTurns(snapshot);
  const children = listChildren(snapshot, RICH, "agent-a");
  expect(children.length).toBeGreaterThanOrEqual(3);
  // The same tool call id in two turns, and twelve items of one frame.
  expect(top.filter((item) => item.itemId === "call").length).toBe(2);
  const frame = turns[2]!.items;
  expect(frame.map((item) => item.itemId)).toEqual(
    Array.from({ length: 12 }, (_, n) => `message:block:${n}`),
  );
  expect(new Set(frame.map((item) => item.ordinal)).size).toBe(1);

  for (const limit of [1, 2, 5, 50, 200]) {
    for (const turn of turns) {
      const listed = everyItem(pages, { sessionId: s.id, turnId: turn.turnId, limit });
      expect(plain(listed)).toEqual(plain(turn.items));
    }
    const inside = everyItem(pages, {
      sessionId: s.id,
      turnId: RICH,
      parentItemId: "agent-a",
      limit,
    });
    expect(plain(inside)).toEqual(plain(children));
    // No turn: every turn's top-level items in one order, children left out.
    expect(plain(everyItem(pages, { sessionId: s.id, limit }))).toEqual(plain(top));
    // No turn, one parent: its children wherever they are.
    const anywhere = everyItem(pages, { sessionId: s.id, parentItemId: "agent-a", limit });
    expect(plain(anywhere)).toEqual(plain(children));
  }
  const lengths = [1, 3, 2, 7, 1, 200];
  const mixed = everyItem(pages, { sessionId: s.id }, (page) => lengths[page]);
  expect(ids(mixed)).toEqual(ids(top));
  // Defaults: ascending, fifty a page.
  const defaults = itemsPage(pages, { sessionId: s.id });
  expect(ids(defaults.data)).toEqual(ids(top));
  expect(defaults.nextCursor).toBeUndefined();
  // Filters that match nothing are an empty list, not an error, and give no cursor to follow.
  const none = itemsPage(pages, { sessionId: s.id, turnId: "no-such-turn" });
  expect(none).toEqual({ data: [] });
  expect(itemsPage(pages, { sessionId: s.id, turnId: RICH, parentItemId: "none" })).toEqual({
    data: [],
  });
});

test("an item cursor reads backwards from its first row, and sees what was appended", () => {
  const h = home();
  const s = session(h, "item-directions");
  s.write([started(run(0)), blocks(run(0), "message", 12)]);
  const { pages } = reader(h);
  const name = (n: number) => `message:block:${n}`;
  const list = (params: Partial<ItemsParams>) => {
    const page = itemsPage(pages, { sessionId: s.id, turnId: run(0), ...params });
    return { ...page, itemIds: page.data.map((item) => item.itemId) };
  };
  // Cut in the middle of one frame: block 10 follows block 9, not block 1.
  const first = list({ limit: 5 });
  expect(first.itemIds).toEqual([0, 1, 2, 3, 4].map(name));
  const second = list({ limit: 5, cursor: first.nextCursor });
  expect(second.itemIds).toEqual([5, 6, 7, 8, 9].map(name));
  const third = list({ limit: 5, cursor: second.nextCursor });
  expect(third.itemIds).toEqual([10, 11].map(name));
  expect(third.nextCursor).toBeUndefined();

  // Backwards from the second page: its first row, then the rows before it, newest first.
  const back = list({ limit: 3, cursor: second.backwardsCursor });
  expect(back.itemIds).toEqual([5, 4, 3].map(name));
  expect(list({ limit: 10, cursor: back.nextCursor }).itemIds).toEqual([2, 1, 0].map(name));
  // And forwards again from that page's first row.
  expect(list({ limit: 2, cursor: back.backwardsCursor }).itemIds).toEqual([5, 6].map(name));

  // Rows appended after a cursor was issued are read by it.
  s.write([blocks(run(0), "later", 3), done(run(0))]);
  const after = list({ cursor: second.nextCursor });
  expect(after.itemIds).toEqual([
    name(10),
    name(11),
    "later:block:0",
    "later:block:1",
    "later:block:2",
  ]);
  expect(list({ cursor: third.backwardsCursor }).itemIds).toEqual(
    [10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0].map(name),
  );
});

test("ids of 512 multi-byte characters page through cursors inside the protocol limit", () => {
  const h = home();
  const s = session(h, "long-ids");
  const R = "run-long";
  const message = "界".repeat(503);
  const agent = "代".repeat(300);
  const child = "子".repeat(200);
  s.write([
    started(R),
    blocks(R, message, 12),
    { type: "agent_start", agentId: agent, description: "long parent", runId: R },
    blocks(R, child, 12, agent),
  ]);
  const { pages } = reader(h);
  const snapshot = reference(h, s.id);
  const top = listTurns(snapshot)[0]!.items;
  const eleventh = top[10]!.itemId;
  expect(eleventh).toBe(message + ":block:10");
  expect(eleventh.length).toBe(512);
  expect(Buffer.byteLength(eleventh)).toBe(1518);
  const children = listChildren(snapshot, R, agent);
  expect(children.length).toBe(12);
  expect(children[10]!.itemId.length).toBeGreaterThan(500);

  const cursors: string[] = [];
  const walk = (params: ItemsParams) => {
    const data: SessionItem[] = [];
    let cursor: string | undefined;
    do {
      const page = itemsPage(pages, { ...params, limit: 1, ...(cursor && { cursor }) });
      data.push(...page.data);
      for (const token of [page.nextCursor, page.backwardsCursor]) if (token) cursors.push(token);
      cursor = page.nextCursor;
    } while (cursor && data.length <= 13);
    return data;
  };
  expect(plain(walk({ sessionId: s.id, turnId: R }))).toEqual(plain(top));
  expect(plain(walk({ sessionId: s.id }))).toEqual(plain(top));
  expect(plain(walk({ sessionId: s.id, turnId: R, parentItemId: agent }))).toEqual(plain(children));
  expect(plain(walk({ sessionId: s.id, parentItemId: agent }))).toEqual(plain(children));
  expect(cursors.length).toBeGreaterThan(80);
  for (const token of cursors) expect(token.length).toBeLessThanOrEqual(256);
  // Sorted by the complete ids: the second block follows the first, the eleventh the tenth.
  expect(top.map((item) => item.itemId)).toEqual(
    Array.from({ length: 12 }, (_, n) => `${message}:block:${n}`).concat(agent),
  );
});

test("a cursor is refused for any other listing, Session, Host, access domain or text", () => {
  const h = home();
  const s = session(h, "scoped");
  const other = session(h, "bystander");
  for (const target of [s, other]) {
    target.write(plainTurn(0));
    target.write(richTurn());
    target.write(plainTurn(2));
  }
  const { pages } = reader(h);
  const invalid = { status: "invalid", reason: "cursor" };
  const base = { hostId: HOST, sessionId: s.id };
  const opened = openPage(pages, s.id, { limit: 1 });
  const turnCursor = turnsPage(pages, { sessionId: s.id, limit: 1 }).nextCursor!;
  const inTurn = itemsPage(pages, { sessionId: s.id, turnId: RICH, limit: 1 }).nextCursor!;
  const inParent = itemsPage(pages, {
    sessionId: s.id,
    turnId: RICH,
    parentItemId: "agent-a",
    limit: 1,
  }).nextCursor!;
  const acrossTurns = itemsPage(pages, { sessionId: s.id, limit: 1 }).nextCursor!;
  const acrossParent = itemsPage(pages, {
    sessionId: s.id,
    parentItemId: "agent-a",
    limit: 1,
  }).nextCursor!;

  // Each works where it was issued, and `open` continues in `turns/list`.
  expect<unknown>(pages.turns({ ...base, cursor: opened.backwardsCursor }, context).status).toBe(
    "ok",
  );
  expect<unknown>(pages.turns({ ...base, cursor: turnCursor }, context).status).toBe("ok");
  const scopes: [string, object][] = [
    [inTurn, { turnId: RICH }],
    [inParent, { turnId: RICH, parentItemId: "agent-a" }],
    [acrossTurns, {}],
    [acrossParent, { parentItemId: "agent-a" }],
  ];
  for (const [cursor, filter] of scopes) {
    expect<unknown>(pages.items({ ...base, ...filter, cursor }, context).status).toBe("ok");
    // No other filter accepts it.
    for (const [, another] of scopes)
      if (another !== filter)
        expect<unknown>(pages.items({ ...base, ...another, cursor }, context)).toEqual(invalid);
    expect<unknown>(pages.items({ ...base, turnId: run(0), cursor }, context)).toEqual(invalid);
    // Nor another method, Session, Host or connection.
    expect<unknown>(pages.turns({ ...base, cursor }, context)).toEqual(invalid);
    const elsewhere = { ...base, ...filter, cursor };
    expect<unknown>(pages.items({ ...elsewhere, sessionId: other.id }, context)).toEqual(invalid);
    expect<unknown>(
      pages.items({ ...elsewhere, hostId: "host-2" }, { ...context, hostId: "host-2" }),
    ).toEqual(invalid);
    expect<unknown>(pages.items(elsewhere, { ...context, access: "device:two" })).toEqual(invalid);
  }
  for (const cursor of [turnCursor, opened.backwardsCursor!]) {
    expect<unknown>(pages.items({ ...base, cursor }, context)).toEqual(invalid);
    expect<unknown>(pages.turns({ ...base, sessionId: other.id, cursor }, context)).toEqual(
      invalid,
    );
    expect<unknown>(pages.turns({ ...base, cursor }, { ...context, access: "device:two" })).toEqual(
      invalid,
    );
  }
  // Changed text, another spelling, another process.
  const flipped = inTurn.slice(0, 40) + (inTurn[40] === "A" ? "B" : "A") + inTurn.slice(41);
  for (const cursor of [flipped, inTurn + "=", inTurn.slice(1), "not-a-cursor"])
    expect<unknown>(pages.items({ ...base, turnId: RICH, cursor }, context)).toEqual(invalid);
  const restarted = new SessionHistoryPages(reader(h).index);
  expect<unknown>(restarted.items({ ...base, turnId: RICH, cursor: inTurn }, context)).toEqual(
    invalid,
  );
});

test("a cursor from another incarnation of the Session expires with -32021", () => {
  const h = home();
  const s = session(h, "replaced");
  for (let n = 0; n < 3; n++) s.write(plainTurn(n));
  const { pages } = reader(h);
  const turnCursor = turnsPage(pages, { sessionId: s.id, limit: 1 }).nextCursor!;
  const itemCursor = itemsPage(pages, { sessionId: s.id, limit: 1 }).nextCursor!;
  // The Session directory is deleted and created again under the same id.
  fs.rmSync(s.directory, { recursive: true });
  const fresh = session(h, s.id);
  for (let n = 0; n < 3; n++) fresh.write(plainTurn(n));
  const base = { hostId: HOST, sessionId: s.id };
  const expired = { status: "expired", code: -32021 };
  expect<unknown>(pages.turns({ ...base, cursor: turnCursor }, context)).toEqual(expired);
  expect<unknown>(pages.items({ ...base, cursor: itemCursor }, context)).toEqual(expired);
  // Opening again gives cursors of the new incarnation.
  const again = turnsPage(pages, { sessionId: s.id, limit: 1 });
  expect(turnsPage(pages, { sessionId: s.id, cursor: again.nextCursor! }).data.length).toBe(2);
});

test("a revoked anchor continues from its place; the same id created again is a new row", () => {
  const h = home();
  const s = session(h, "revoked");
  const R = "run-retry";
  s.write([started(R), user(R, "request"), call(R, "before"), result(R, "before", "ok")]);
  s.write([call(R, "flaky")]);
  const { pages } = reader(h);
  const list = (params: Partial<ItemsParams>) => {
    const page = itemsPage(pages, { sessionId: s.id, turnId: R, ...params });
    return { ...page, itemIds: page.data.map((item) => item.itemId) };
  };
  const before = list({});
  expect(before.itemIds.length).toBe(3);
  const [first, second] = before.itemIds as [string, string, string];
  const revoked = before.data[2]!;
  expect(revoked).toMatchObject({ itemId: "flaky", status: "inProgress" });
  // Cursors anchored on the row that is about to be revoked, in one turn and across turns.
  const anchored = (filter: Partial<ItemsParams>) => {
    const row = list({ ...filter, limit: 1, cursor: list({ ...filter, limit: 2 }).nextCursor });
    expect(row.itemIds).toEqual([revoked.itemId]);
    expect(row.nextCursor).toBeUndefined();
    return row.backwardsCursor!;
  };
  const backFromIt = anchored({});
  const backAcrossTurns = anchored({ turnId: undefined });
  const afterIt = list({ limit: 2, cursor: list({ limit: 1 }).nextCursor });
  expect(afterIt.itemIds).toEqual([second, revoked.itemId]);
  // Anchored on the row before it, which stays.
  const beforeIt = list({ limit: 2 }).nextCursor!;

  // The request fails and its tool placeholder is revoked.
  s.write([{ type: "tombstone", messageId: "flaky", runId: R }]);
  expect(list({}).itemIds).toEqual([first, second]);
  // Backwards from the revoked row: the rows before its place, each once.
  expect(list({ cursor: backFromIt }).itemIds).toEqual([second, first]);
  expect(list({ turnId: undefined, cursor: backAcrossTurns }).itemIds).toEqual([second, first]);
  expect(list({ cursor: beforeIt }).itemIds).toEqual([]);

  // The retry writes the same id again, at a later place.
  s.write([
    call(R, "flaky"),
    result(R, "flaky", "retried"),
    call(R, "after"),
    result(R, "after", "ok"),
  ]);
  const now = list({});
  expect(plain(now.data)).toEqual(plain(listTurns(reference(h, s.id))[0]!.items));
  const again = now.data[2]!;
  expect(again).toMatchObject({ status: "completed", result: { text: "retried" } });
  expect(again.itemId).toBe(revoked.itemId);
  expect(again.ordinal).toBeGreaterThan(revoked.ordinal);
  expect(now.itemIds).toEqual([first, second, again.itemId, "after"]);

  // The new row is not the old anchor: backwards still ends before the old place,
  expect(list({ cursor: backFromIt }).itemIds).toEqual([second, first]);
  expect(list({ turnId: undefined, cursor: backAcrossTurns }).itemIds).toEqual([second, first]);
  // and forwards from before it reaches everything written since, the new row once.
  expect(list({ cursor: beforeIt }).itemIds).toEqual([again.itemId, "after"]);
  // A cursor anchored on the new row is exact again.
  const tail = list({ limit: 1, cursor: beforeIt });
  expect(tail.itemIds).toEqual([again.itemId]);
  expect(list({ cursor: tail.nextCursor }).itemIds).toEqual(["after"]);
  expect(list({ cursor: tail.backwardsCursor }).itemIds).toEqual([again.itemId, second, first]);
});

test("pages follow a growing journal: more reads, more turns, the same rows", () => {
  const h = home();
  const s = session(h, "growing");
  const { pages, index } = reader(h);
  let previous = 0;
  for (let n = 0; n < 6; n++) {
    s.write(plainTurn(n).slice(0, 4));
    const running = openPage(pages, s.id, { itemsView: "full" });
    expect(plain(running.turns)).toEqual(expectedTurns(reference(h, s.id), "full"));
    expect(running.turns[0]!.status).toBe("inProgress");
    s.write(plainTurn(n).slice(4));
    const snapshot = reference(h, s.id);
    for (let again = 0; again < 2; again++) {
      const opened = openPage(pages, s.id, { itemsView: "full" });
      expect(plain(opened.turns)).toEqual(expectedTurns(snapshot, "full"));
      expect(opened.watermark).toBeGreaterThan(previous);
      expect(plain(everyItem(pages, { sessionId: s.id, limit: 3 }))).toEqual(
        plain(topLevelAcrossTurns(snapshot)),
      );
      expect(plain(everyTurn(pages, { sessionId: s.id, limit: 2 }))).toEqual(
        expectedTurns(snapshot, "summary"),
      );
    }
    previous = openPage(pages, s.id).watermark;
  }
  // A read with nothing new projects nothing.
  expect(index.project(s.id)).toMatchObject({ status: "ok", events: 0, bytesRead: 0 });
});

test("deferred output leaves bodies out of the page and unchanged in the index", () => {
  const h = home();
  const s = session(h, "deferred");
  const R = run(0);
  const output = "line 界😀\n".repeat(2000);
  s.write([
    started(R),
    user(R, "request"),
    call(R, "call"),
    result(R, "call", output),
    {
      type: "turn_diff",
      turnId: R,
      runId: R,
      cwd: "workspace",
      files: [
        { path: "workspace/a.ts", status: "modified", diff: "@@ a\n+界", added: 1, removed: 0 },
      ],
      trackedPaths: [],
      toolCallIds: [],
      omissions: [],
      complete: true,
    },
    { type: "error", error: "failure 界", runId: R },
    say(R, "final answer"),
    done(R, "final answer"),
  ]);
  const { pages } = reader(h);
  const rows = () => {
    const db = sqliteDriver()!(join(h.v2, SESSION_HISTORY_FILE), true);
    try {
      return db.all("SELECT * FROM items WHERE sessionId = ? ORDER BY itemId", [s.id]);
    } finally {
      db.close();
    }
  };
  const full = itemsPage(pages, { sessionId: s.id, turnId: R });
  const stored = rows();
  const read = pages.items(
    { hostId: HOST, sessionId: s.id, turnId: R, deferOutput: true },
    context,
  );
  const lean = ok("session-v2/items/list", read);
  expect(ids(lean.data)).toEqual(ids(full.data));
  const byType = (data: SessionItem[], type: string) =>
    data.find((item) => item.type === type) as Record<string, any>;
  expect(byType(lean.data, "commandExecution")).toEqual({
    ...byType(full.data, "commandExecution"),
    result: {
      text: "",
      truncated: true,
      totalLength: Buffer.byteLength(output),
      utf16Length: output.length,
    },
  });
  expect(byType(lean.data, "fileChange").files).toEqual([
    { path: "workspace/a.ts", status: "modified", diffDeferred: true, added: 1, removed: 0 },
  ]);
  for (const type of ["userMessage", "notice", "agentMessage"])
    expect(byType(lean.data, type)).toEqual(byType(full.data, type));
  expect(byType(lean.data, "agentMessage")).toMatchObject({ final: true });
  if (read.status !== "ok") throw new Error(read.status);
  expect(read.bytes).toBeLessThan(Buffer.byteLength(JSON.stringify(full)) - 20_000);
  // The index still holds, and returns, exactly what it held.
  expect(rows()).toEqual(stored);
  expect(itemsPage(pages, { sessionId: s.id, turnId: R }).data).toEqual(full.data);
  expect(byType(full.data, "commandExecution").result.text).toBe(output);
});

test("no page uses OFFSET, loads bodies in bulk, or returns a private column", () => {
  const h = home();
  const s = session(h, "bounded");
  for (let n = 0; n < 40; n++) s.write(plainTurn(n));
  s.write(richTurn());
  const { pages, statements } = reader(h);
  openPage(pages, s.id);
  statements.length = 0;
  const results: unknown[] = [openPage(pages, s.id, { itemsView: "full" })];
  results.push(everyTurn(pages, { sessionId: s.id, itemsView: "full", limit: 7 }));
  results.push(everyTurn(pages, { sessionId: s.id, limit: 7, sortDirection: "asc" }));
  results.push(everyItem(pages, { sessionId: s.id, limit: 9 }));
  results.push(
    everyItem(pages, { sessionId: s.id, turnId: RICH, parentItemId: "agent-a", limit: 1 }),
  );
  expect(statements.length).toBeGreaterThan(100);
  for (const { sql } of statements) {
    expect(sql).not.toContain("OFFSET");
    for (const column of ["detailFrom", "detailThrough", "attachmentRefs"])
      expect(sql).not.toContain(column);
    // An item body is read one row at a time, by row id or primary key.
    if (sql.includes(" json FROM items"))
      expect(sql.includes("WHERE rowid = ?") || sql.includes("AND itemId = ?")).toBe(true);
    expect(sql.includes("SELECT *") && sql.includes("FROM items")).toBe(false);
  }
  const text = JSON.stringify(results);
  for (const column of [
    "detailFrom",
    "detailThrough",
    "attachmentRefs",
    '"sessionId":"bounded","turnId"',
  ])
    expect(text).not.toContain(column);

  // One small page of a long Session reads a bounded number of rows, not the Session.
  statements.length = 0;
  itemsPage(pages, { sessionId: s.id, limit: 5 });
  const listed = statements.filter(({ sql }) => sql.includes("FROM items"));
  expect(listed.filter(({ sql }) => sql.includes(" json FROM items")).length).toBe(5);
  for (const { sql, params } of listed)
    if (sql.includes("LIMIT ?")) expect(params.at(-1) as number).toBeLessThanOrEqual(64);
  expect(listed.length).toBeLessThanOrEqual(8);
});

test("a page's size is known from each item measured once, not from the page serialized again", () => {
  const h = home();
  const s = session(h, "measured");
  const R = run(0);
  s.write([
    started(R),
    ...Array.from({ length: 200 }, (_, n) => user(R, `message ${n} ` + "界".repeat(500))),
  ]);
  const { pages } = reader(h);
  itemsPage(pages, { sessionId: s.id, limit: 1 });
  const stringify = JSON.stringify;
  let serialized = 0;
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    const text = stringify(...args);
    serialized += text?.length ?? 0;
    return text;
  }) as typeof JSON.stringify;
  let read;
  try {
    read = pages.items({ hostId: HOST, sessionId: s.id, limit: 200 }, context);
  } finally {
    JSON.stringify = stringify;
  }
  const page = ok("session-v2/items/list", read);
  expect(page.data.length).toBe(200);
  const size = stringify(page).length;
  expect(size).toBeGreaterThan(200 * 500);
  expect(serialized).toBeLessThan(size * 1.5);
  expect(size).toBeLessThan(MiB);
});

// The sanitized recordings of step 1: real event shapes of every runtime and scene.
const recorded: { runtime: string; scenes: string[]; events: object[] }[] = JSON.parse(
  fs.readFileSync(
    fileURLToPath(new URL("../../../../tests/fixtures/session-v2/recorded.json", import.meta.url)),
    "utf8",
  ),
);
for (const [n, sample] of recorded.entries()) {
  test(`recording ${n} (${sample.runtime}: ${sample.scenes.join(", ")}) pages to what core folds`, () => {
    const h = home();
    const s = session(h, "recorded-" + n);
    const { pages } = reader(h);
    const half = Math.ceil(sample.events.length / 2);
    // Read while half of it is written, then again when it is whole.
    for (const events of [sample.events.slice(0, half), sample.events.slice(half)]) {
      s.write(events);
      const snapshot = reference(h, s.id);
      const turns = listTurns(snapshot);
      for (const view of ["notLoaded", "summary", "full"] as const) {
        const listed = everyTurn(pages, { sessionId: s.id, itemsView: view, limit: 3 });
        expect(plain(listed)).toEqual(expectedTurns(snapshot, view));
      }
      expect(plain(everyItem(pages, { sessionId: s.id, limit: 7 }))).toEqual(
        plain(topLevelAcrossTurns(snapshot)),
      );
      for (const turn of turns) {
        const filter = { sessionId: s.id, turnId: turn.turnId };
        expect(plain(everyItem(pages, { ...filter, limit: 4 }))).toEqual(plain(turn.items));
        // Every item that has children, at any depth, lists exactly them.
        const parents = new Set(
          Object.values(snapshot.items[turn.turnId] ?? {}).flatMap(
            (item) => item.parentItemId ?? [],
          ),
        );
        for (const parentItemId of parents)
          expect(plain(everyItem(pages, { ...filter, parentItemId, limit: 5 }))).toEqual(
            plain(listChildren(snapshot, turn.turnId, parentItemId)),
          );
      }
    }
  });
}
