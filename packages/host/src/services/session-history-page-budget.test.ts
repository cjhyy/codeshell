import { afterEach, expect, test } from "bun:test";
import {
  listChildren,
  listTurns,
  sessionItemLimits as limits,
  sessionV3,
  type SessionItem,
} from "@cjhyy/code-shell-core/session-v2";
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
  listsItems,
  expectedTurn,
  expectedTurns,
  turnDiff,
  outputTurn,
  views,
} from "./session-history-pages.fixture.js";

afterEach(cleanupHistoryFixtures);

test("a turn with more than 200 top-level items is a summary; its items are listed in pages", () => {
  const h = home();
  const s = session(h, "many-items");
  const BIG = run(1);
  s.write(plainTurn(0));
  s.write([started(BIG), user(BIG, "request"), blocks(BIG, "m", 205), done(BIG)]);
  s.write(plainTurn(2));
  const { pages } = reader(h);
  const snapshot = reference(h, s.id);
  const all = listTurns(snapshot)[1]!.items;
  expect(all.length).toBe(206);

  // The turn after a full one does not fit as `full`: the page ends before it.
  const first = turnsPage(pages, { sessionId: s.id, itemsView: "full" });
  expect(views(first.data)).toEqual([[run(2), "full"]]);
  // At the head of its own page it is returned as what it really is, and the listing goes on.
  const second = turnsPage(pages, {
    sessionId: s.id,
    itemsView: "full",
    cursor: first.nextCursor!,
  });
  expect(views(second.data)).toEqual([
    [BIG, "summary"],
    [run(0), "full"],
  ]);
  expect(second.nextCursor).toBeUndefined();
  expect(plain(second.data[0])).toEqual(plain(expectedTurn(snapshot, BIG, "summary")));
  expect(plain(second.data[1])).toEqual(plain(expectedTurn(snapshot, run(0), "full")));
  expect(views(openPage(pages, s.id, { itemsView: "full", limit: 1 }).turns)).toEqual([
    [run(2), "full"],
  ]);
  const ascending = everyTurn(pages, { sessionId: s.id, itemsView: "full", sortDirection: "asc" });
  expect(views(ascending)).toEqual([
    [run(0), "full"],
    [BIG, "summary"],
    [run(2), "full"],
  ]);

  // 50 by default, 200 at most, and nothing lost between pages.
  const page = itemsPage(pages, { sessionId: s.id, turnId: BIG });
  expect(page.data.length).toBe(limits.itemsPageDefault);
  const widest = itemsPage(pages, { sessionId: s.id, turnId: BIG, limit: 200 });
  expect(widest.data.length).toBe(200);
  const rest = itemsPage(pages, {
    sessionId: s.id,
    turnId: BIG,
    limit: 200,
    cursor: widest.nextCursor!,
  });
  expect(rest.data.length).toBe(6);
  expect(rest.nextCursor).toBeUndefined();
  expect(plain([...widest.data, ...rest.data])).toEqual(plain(all));
  expect(plain(everyItem(pages, { sessionId: s.id, turnId: BIG }))).toEqual(plain(all));
  // Across turns the 206 are between their neighbours' items.
  const across = everyItem(pages, { sessionId: s.id, limit: 200 });
  expect(plain(across)).toEqual(plain(topLevelAcrossTurns(snapshot)));
});

test("hundreds of children stay behind their parent until they are asked for", () => {
  const h = home();
  const s = session(h, "many-children");
  const R = run(0);
  s.write([
    started(R),
    user(R, "request"),
    { type: "agent_start", agentId: "agent-a", description: "task", runId: R },
    blocks(R, "c", 260, "agent-a"),
    blocks(R, "d", 150, "agent-a"),
    say(R, "done"),
    done(R, "done"),
  ]);
  const { pages } = reader(h);
  const snapshot = reference(h, s.id);
  const children = listChildren(snapshot, R, "agent-a");
  expect(children.length).toBe(410);
  const [turn] = turnsPage(pages, { sessionId: s.id, itemsView: "full" }).data;
  expect(turn!.itemsView).toBe("full");
  expect(turn!.items!.map((item) => item.type)).toEqual([
    "userMessage",
    "subAgent",
    "agentMessage",
  ]);
  expect(turn!.items![1]).toMatchObject({ childCount: 410 });
  expect(ids(everyItem(pages, { sessionId: s.id }))).toEqual(ids(turn!.items!));
  const filter = { sessionId: s.id, turnId: R, parentItemId: "agent-a" };
  const first = itemsPage(pages, { ...filter, limit: 200 });
  expect(first.data.length).toBe(200);
  expect(plain(everyItem(pages, { ...filter, limit: 200 }))).toEqual(plain(children));
  expect(plain(everyItem(pages, filter, (page) => [7, 199, 1, 200, 200][page]))).toEqual(
    plain(children),
  );
  // Backwards from the last page, the same rows in reverse.
  const pagesOf = [first];
  while (pagesOf.at(-1)!.nextCursor && pagesOf.length < 4)
    pagesOf.push(itemsPage(pages, { ...filter, limit: 200, cursor: pagesOf.at(-1)!.nextCursor! }));
  const back = everyItem(pages, {
    ...filter,
    limit: 200,
    cursor: pagesOf.at(-1)!.backwardsCursor!,
  });
  expect(ids(back)).toEqual(ids(children.slice(0, 401)).reverse());
});

test("full turns end a page before it would pass 1 MiB, and none is cut", () => {
  const h = home();
  const s = session(h, "heavy-turns");
  const output = "o".repeat(60_000);
  for (let n = 0; n < 5; n++) s.write(outputTurn(n, 5, output));
  const { pages } = reader(h);
  const snapshot = reference(h, s.id);
  const first = turnsPage(pages, { sessionId: s.id, itemsView: "full" });
  expect(views(first.data)).toEqual([4, 3, 2].map((n) => [run(n), "full"]));
  const second = turnsPage(pages, {
    sessionId: s.id,
    itemsView: "full",
    cursor: first.nextCursor!,
  });
  expect(views(second.data)).toEqual([1, 0].map((n) => [run(n), "full"]));
  expect(second.nextCursor).toBeUndefined();
  expect(plain([...first.data, ...second.data])).toEqual(expectedTurns(snapshot, "full"));
  const size = Buffer.byteLength(JSON.stringify(first));
  expect(size).toBeGreaterThan(900_000);
  expect(size).toBeLessThanOrEqual(MiB);
  // `open` keeps to the same page with its record and pending requests included.
  const opened = openPage(pages, s.id, { itemsView: "full", limit: 10 });
  expect(views(opened.turns)).toEqual(views(first.data));
  expect(
    views(turnsPage(pages, { sessionId: s.id, cursor: opened.backwardsCursor! }).data),
  ).toEqual([1, 0].map((n) => [run(n), "summary"]));
  // The summaries of all five are a fraction of one full turn.
  const summaries = pages.turns({ hostId: HOST, sessionId: s.id }, context);
  if (summaries.status !== "ok") throw new Error(summaries.status);
  expect(summaries.result.data.length).toBe(5);
  expect(summaries.bytes).toBeLessThan(8 * 1024);
});

test("a turn past 1 MiB is a summary, a summary past 1 MiB is not loaded, and items page by bytes", () => {
  const h = home();
  const s = session(h, "oversized-turns");
  // 60,000 control characters are 360,000 bytes of JSON.
  const escaped = "\u0001".repeat(60_000);
  const LOUD = run(2);
  s.write(outputTurn(0, 18, "o".repeat(60_000)));
  s.write(outputTurn(1, 4, escaped));
  s.write([
    started(LOUD),
    user(LOUD, "request"),
    ...Array.from({ length: 20 }, (_, k) => ({
      type: "error",
      error: `failure ${k} ` + "界".repeat(20_000),
      runId: LOUD,
    })),
  ]);
  const { pages } = reader(h);
  const snapshot = reference(h, s.id);
  const sizeOf = (turnId: string, view: "full" | "summary") =>
    Buffer.byteLength(JSON.stringify(expectedTurn(snapshot, turnId, view)));
  expect(sizeOf(run(0), "full")).toBeGreaterThan(MiB);
  expect(sizeOf(run(1), "full")).toBeGreaterThan(MiB);
  expect(listTurns(snapshot)[1]!.items.length).toBe(6);
  expect(sizeOf(LOUD, "summary")).toBeGreaterThan(MiB);

  for (const itemsView of ["full", "summary"] as const) {
    const listed = everyTurn(pages, { sessionId: s.id, itemsView, limit: 1 });
    expect(views(listed)).toEqual([
      [LOUD, "notLoaded"],
      [run(1), "summary"],
      [run(0), "summary"],
    ]);
    expect(plain(listed)).toEqual(
      plain([
        expectedTurn(snapshot, LOUD, "notLoaded"),
        expectedTurn(snapshot, run(1), "summary"),
        expectedTurn(snapshot, run(0), "summary"),
      ]),
    );
    // In one request: the first turn degrades, the next ones still fit as summaries.
    const together = turnsPage(pages, { sessionId: s.id, itemsView });
    expect(views(together.data).slice(0, 1)).toEqual([[LOUD, "notLoaded"]]);
    expect(views(everyTurn(pages, { sessionId: s.id, itemsView }))).toEqual(views(listed));
  }

  // What the turns left out is all there, a page of bytes at a time.
  for (const turn of listTurns(snapshot)) {
    const filter = { sessionId: s.id, turnId: turn.turnId };
    const first = itemsPage(pages, filter);
    expect(first.data.length).toBeLessThan(turn.items.length);
    expect(first.nextCursor).toBeDefined();
    expect(plain(everyItem(pages, filter))).toEqual(plain(turn.items));
    expect(plain(everyItem(pages, { ...filter, limit: 200 }))).toEqual(plain(turn.items));
  }
  // Two escaped results fill a page that fifty plain ones would not.
  expect(itemsPage(pages, { sessionId: s.id, turnId: run(1) }).data.length).toBe(3);
  // With output deferred the whole turn is one small page, and the lengths are still stated.
  const lean = pages.items(
    { hostId: HOST, sessionId: s.id, turnId: run(0), deferOutput: true },
    context,
  );
  if (lean.status !== "ok") throw new Error(lean.status);
  expect(lean.result.data.length).toBe(20);
  expect(lean.bytes).toBeLessThan(16 * 1024);
  expect(lean.result.data[1]).toMatchObject({ result: { text: "", totalLength: 60_000 } });
});

test("one item larger than a page is reduced with its marks, or refused; never an empty page", () => {
  const h = home();
  const s = session(h, "oversized-items");
  const path = (n: number) => `workspace/${"深".repeat(730)}/${String(n).padStart(4, "0")}.ts`;
  const control = '\u0001\u0002"\\'.repeat(limits.largeField / 4);
  const PATHS = run(0);
  const DIFFS = run(1);
  const TASKS = run(2);
  s.write([
    started(PATHS),
    user(PATHS, "request"),
    turnDiff(
      PATHS,
      Array.from({ length: 512 }, (_, n) => ({
        path: path(n),
        status: "modified",
        diff: "@@ " + n,
        added: n,
        removed: 1,
      })),
    ),
    say(PATHS, "done"),
    done(PATHS, "done"),
  ]);
  s.write([
    started(DIFFS),
    turnDiff(
      DIFFS,
      Array.from({ length: 5 }, (_, n) => ({
        path: `workspace/f${n}.bin`,
        status: "modified",
        diff: control,
        added: 9,
        removed: 9,
      })),
    ),
    done(DIFFS),
  ]);
  s.write([
    started(TASKS),
    {
      type: "task_update",
      runId: TASKS,
      tasks: Array.from({ length: limits.todoItems }, (_, n) => ({
        id: String(n),
        subject: "务😀".repeat(2700) + n,
        activeForm: "进行".repeat(4000),
        status: "pending",
      })),
    },
    done(TASKS),
  ]);
  const { pages, db } = reader(h);
  const snapshot = reference(h, s.id);
  const stored = (turnId: string, type: string) =>
    plain(listTurns(snapshot).find((turn) => turn.turnId === turnId)!.items).find(
      (item) => item.type === type,
    ) as Record<string, any>;
  const rows = () =>
    db.all("SELECT * FROM items WHERE sessionId = ? ORDER BY turnId, itemId", [s.id]);
  itemsPage(pages, { sessionId: s.id, limit: 1 });
  const before = rows();
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

  // 512 paths of 2,200 bytes: whole files that fit one page, marked, everything else as stored.
  const whole = stored(PATHS, "fileChange");
  expect(size(whole)).toBeGreaterThan(MiB);
  const listed = everyItem(pages, { sessionId: s.id, turnId: PATHS });
  expect(listed.map((item) => item.type)).toEqual(["userMessage", "fileChange", "agentMessage"]);
  const reduced = listed[1] as Record<string, any>;
  expect(reduced.filesTruncated).toBe(true);
  expect(reduced.files.length).toBeGreaterThan(400);
  expect(reduced.files.length).toBeLessThan(512);
  reduced.files.forEach((file: any, n: number) => {
    const { diff: _, ...kept } = whole.files[n];
    expect(file).toEqual({ ...kept, diffDeferred: true });
  });
  const { files: _files, filesTruncated: _cut, ...rest } = reduced;
  const { files: _all, ...original } = whole;
  expect(rest).toEqual(original);
  expect(size(reduced)).toBeGreaterThan(MiB - 8192);
  // The same reduced item wherever a page reaches it, here alone on a page of one.
  const alone = itemsPage(pages, {
    sessionId: s.id,
    turnId: PATHS,
    limit: 1,
    cursor: itemsPage(pages, { sessionId: s.id, turnId: PATHS, limit: 1 }).nextCursor!,
  });
  expect(alone.data).toEqual([listed[1]!]);

  // Four 64 KiB diffs that JSON escapes past 1 MiB: every file kept, each diff read per file.
  const diffs = stored(DIFFS, "fileChange");
  expect(size(diffs)).toBeGreaterThan(MiB);
  const [deferred] = itemsPage(pages, { sessionId: s.id, turnId: DIFFS }).data as Record<
    string,
    any
  >[];
  expect(deferred!.filesTruncated).toBeUndefined();
  expect(deferred!.files).toEqual(
    diffs.files.map(({ diff: _, ...file }: any) => ({ ...file, diffDeferred: true })),
  );

  // 256 long tasks: whole tasks, marked.
  const tasks = stored(TASKS, "todoList");
  expect(size(tasks)).toBeGreaterThan(4 * MiB);
  const [list] = itemsPage(pages, { sessionId: s.id, turnId: TASKS }).data as Record<string, any>[];
  expect(list!.tasksTruncated).toBe(true);
  expect(list!.tasks.length).toBeGreaterThan(10);
  expect(list!.tasks).toEqual(tasks.tasks.slice(0, list!.tasks.length));

  // Across turns no page holds two of them, no page is empty, and every item is listed once.
  const across: SessionItem[][] = [];
  for (let cursor: string | undefined, end = false; !end && across.length < 4; ) {
    const page = itemsPage(pages, { sessionId: s.id, limit: 200, ...(cursor && { cursor }) });
    expect(page.data.length).toBeGreaterThan(0);
    across.push(page.data);
    end = !(cursor = page.nextCursor);
  }
  expect(
    across.map(
      (page) => page.filter((item) => "filesTruncated" in item || "tasksTruncated" in item).length,
    ),
  ).toEqual([1, 1]);
  expect(ids(across.flat())).toEqual(ids(topLevelAcrossTurns(snapshot)));
  // The turns say what they are.
  expect(
    views(everyTurn(pages, { sessionId: s.id, itemsView: "full", sortDirection: "asc" })),
  ).toEqual([
    [PATHS, "summary"],
    [DIFFS, "summary"],
    [TASKS, "summary"],
  ]);
  // Nothing was written back.
  expect(rows()).toEqual(before);

  // An item no reduction can fit: said so, with its address, once the page reaches it.
  const option = { label: "选".repeat(2048), description: "述".repeat(8192) };
  const question = { id: "q", question: "问".repeat(8192), options: Array(16).fill(option) };
  const template = db.get("SELECT * FROM items WHERE sessionId = ? AND turnId = ? AND type = ?", [
    s.id,
    TASKS,
    "todoList",
  ])!;
  const goal = {
    itemId: "goal-1",
    turnId: TASKS,
    ordinal: template.ordinal,
    ordinalInFrame: 7,
    updatedOrdinal: template.updatedOrdinal,
    status: "completed",
    source: { channel: "native" },
    type: "goal",
    event: "progress",
    waitingForUserDetail: { level: "consent", questions: Array(8).fill(question) },
  };
  sessionV3["session-v2/items/list"].result.parse({ data: [goal] });
  expect(size(goal)).toBeGreaterThan(MiB);
  db.run("INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
    s.id,
    TASKS,
    goal.itemId,
    null,
    goal.ordinal,
    goal.ordinalInFrame,
    goal.updatedOrdinal,
    goal.type,
    goal.status,
    JSON.stringify(goal),
    null,
    null,
    null,
    null,
    null,
  ]);
  const head = itemsPage(pages, { sessionId: s.id, turnId: TASKS });
  expect(head.data.map((item) => item.type)).toEqual(["todoList"]);
  expect(head.nextCursor).toBeDefined();
  const refused = { status: "tooLarge", turnId: TASKS, itemId: "goal-1" };
  expect<unknown>(
    pages.items({ hostId: HOST, sessionId: s.id, turnId: TASKS, cursor: head.nextCursor }, context),
  ).toEqual(refused);
  expect<unknown>(
    pages.items(
      { hostId: HOST, sessionId: s.id, turnId: TASKS, cursor: head.nextCursor, deferOutput: true },
      context,
    ),
  ).toEqual(refused);
  // The turn is still listed, as a summary.
  expect(views(turnsPage(pages, { sessionId: s.id, itemsView: "full", limit: 1 }).data)).toEqual([
    [TASKS, "summary"],
  ]);
});

test("the first screen costs a summary; the same turns listed in full cost their output", () => {
  const h = home();
  const s = session(h, "first-screen");
  const output = "界😀\u0000 output\n".repeat(4000);
  const long = "😀界 words ".repeat(12_000);
  for (let n = 0; n < 20; n++) {
    const R = run(n);
    s.write([started(R), user(R, long + n), call(R, "call"), result(R, "call", output)]);
    s.write([say(R, long + "reply " + n), done(R, long + "reply " + n)]);
  }
  const { pages, statements } = reader(h);
  const snapshot = reference(h, s.id);
  openPage(pages, s.id);
  statements.length = 0;
  const read = pages.open(
    { hostId: HOST, sessionId: s.id, initialTurnsPage: { limit: 20 } },
    { ...context, session: entry(s.id), pending: nothingPending },
  );
  const opened = ok("session-v2/sessions/open", read);
  if (read.status !== "ok") throw new Error(read.status);
  expect(plain(opened.turns)).toEqual(expectedTurns(snapshot, "summary"));
  expect(opened.turns.length).toBe(20);
  // Twenty turns of long messages inside the 100 KiB first screen.
  expect(read.bytes).toBeLessThanOrEqual(100 * 1024);
  expect(read.bytes).toBeGreaterThan(20 * (limits.summaryUserText + limits.summaryAgentText));
  for (const turn of opened.turns) {
    const [request, reply] = turn.items as Record<string, any>[];
    // Cut on whole characters, with the full length kept.
    for (const [item, cap] of [
      [request, limits.summaryUserText],
      [reply, limits.summaryAgentText],
    ] as const) {
      expect(Buffer.byteLength(item!.text.text)).toBeLessThanOrEqual(cap);
      expect(Buffer.byteLength(item!.text.text)).toBeGreaterThan(cap - 4);
      expect(Buffer.from(item!.text.text).toString()).toBe(item!.text.text);
      expect(item!.text.totalLength).toBeGreaterThan(limits.largeField);
    }
    expect(turn.stats.operations).toBe(1);
  }
  // Two bodies a turn, and not one tool item.
  const bodies = statements.filter(({ sql }) => sql.includes(" json FROM items"));
  expect(bodies.length).toBe(40);
  expect(statements.some(listsItems)).toBe(false);

  // One of those turns listed costs more than the whole first screen,
  const listed = pages.items({ hostId: HOST, sessionId: s.id, turnId: run(0) }, context);
  if (listed.status !== "ok") throw new Error(listed.status);
  ok("session-v2/items/list", listed);
  expect(listed.bytes).toBeGreaterThan(read.bytes);
  expect(plain(listed.result.data)).toEqual(plain(listTurns(snapshot)[0]!.items));
  // and far less once its output is deferred, with the reply still whole.
  const lean = pages.items(
    { hostId: HOST, sessionId: s.id, turnId: run(0), deferOutput: true },
    context,
  );
  if (lean.status !== "ok") throw new Error(lean.status);
  expect(lean.bytes).toBeLessThan(listed.bytes - 60_000);
  expect(lean.result.data.at(-1)).toEqual(listed.result.data.at(-1)!);
  // In full, ten turns do not fit one page: it ends early and says where to go on.
  const full = openPage(pages, s.id, { limit: 10, itemsView: "full" });
  expect(full.turns.length).toBeLessThan(10);
  expect(full.turns.length).toBeGreaterThan(2);
  expect(full.turns.every((turn) => turn.itemsView === "full")).toBe(true);
  expect(full.backwardsCursor).toBeDefined();
  const fullSize = Buffer.byteLength(JSON.stringify(full));
  expect(fullSize).toBeGreaterThan(read.bytes * 5);
});
