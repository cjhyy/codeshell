import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import type { SqlValue, StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  createFoldState,
  foldEvent,
  sessionV3,
  type FoldEvent,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import type { HistoryRead } from "./session-history-pages.js";
import {
  cleanupHistoryFixtures,
  context,
  entry,
  home,
  HOST,
  nothingPending,
  reader,
  session,
} from "./session-history-pages.fixture.js";
import {
  HistoryBatch,
  openSessionHistoryDatabase,
  SESSION_HISTORY_FILE,
} from "./session-history-store.js";

// Synthetic placeholder data only.
afterEach(cleanupHistoryFixtures);

const ID = "scale";
const TURNS = 1400;
const run = (n: number) => "run-" + String(n).padStart(4, "0");
const started = (runId: string) => ({
  type: "session_started",
  sessionId: ID,
  promptTokens: 0,
  runId,
});
const blocks = (runId: string, itemId: string, count: number, agentId?: string) => ({
  type: "assistant_message",
  message: {
    role: "assistant",
    content: Array.from({ length: count }, (_, n) => ({ type: "text", text: "block " + n })),
  },
  itemSource: { channel: "fileTracker", itemId },
  runId,
  ...(agentId ? { agentId } : {}),
});
/** Twelve items a turn. Every tenth has a sub-agent, a waiting child approval and an error. */
function turnEvents(n: number): object[] {
  const R = run(n);
  if (n % 10 !== 5)
    return [
      started(R),
      blocks(R, "m", 12),
      { type: "turn_complete", reason: "completed", runId: R },
    ];
  const agent = "agent-" + n;
  return [
    started(R),
    { type: "session_user_message", text: "request " + n, runId: R },
    { type: "agent_start", agentId: agent, description: "task", runId: R },
    blocks(R, "c", 6, agent),
    {
      type: "approval_requested",
      runId: R,
      agentId: agent,
      requestId: "approve-" + n,
      toolName: "Bash",
      action: "run",
    },
    { type: "error", error: "failure " + n, runId: R },
    blocks(R, "m", 2),
  ];
}

interface Statement {
  sql: string;
  params: readonly SqlValue[];
}

/**
 * A real Session whose journal holds `journal`, and `more` turns folded by
 * core and written by the index's own batch writer. No `ANALYZE` statistics.
 */
function indexed(journal: object[], more: object[][] = []) {
  const h = home();
  session(h, ID).write(journal);
  const { index, pages, statements, db } = reader(h);
  const first = index.project(ID);
  if (first.status !== "ok") throw new Error(first.status);

  const state = createFoldState(ID);
  let ordinal = first.watermark;
  db.transaction(() => {
    for (const events of more) {
      const batch = new HistoryBatch(db, ID);
      for (const event of events)
        batch.apply(foldEvent(state, { event: event as FoldEvent, ordinal: ++ordinal }), []);
      batch.write();
    }
  });
  const count = (table: string) =>
    db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE sessionId = ?`, [ID])!.n;
  expect(db.get("SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'")).toBeUndefined();
  statements.length = 0;
  return {
    db,
    file: join(h.v2, SESSION_HISTORY_FILE),
    dir: h.dir,
    pages,
    statements,
    counts: [count("turns"), count("items")],
  };
}

function ok<T>(method: keyof typeof sessionV3, read: HistoryRead<T>): T {
  if (read.status !== "ok") throw new Error("read failed: " + JSON.stringify(read));
  sessionV3[method].result.parse(read.result);
  return read.result;
}

/** The plan of every statement, in this runtime and in Node. */
function plans(db: StorageDatabase, file: string, dir: string, statements: Statement[]) {
  const distinct = [...new Map(statements.map((statement) => [statement.sql, statement])).values()];
  const here = distinct.map(({ sql, params }) =>
    db
      .all<{ detail: string }>("EXPLAIN QUERY PLAN " + sql, params)
      .map((row) => row.detail)
      .join(" | "),
  );
  const script = join(dir, "plans.mjs");
  const input = join(dir, "statements.json");
  fs.writeFileSync(input, JSON.stringify(distinct));
  fs.writeFileSync(
    script,
    `import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const [file, input] = process.argv.slice(2);
const db = new DatabaseSync(file, { readOnly: true });
const plans = JSON.parse(readFileSync(input, "utf8")).map(({ sql, params }) =>
  db.prepare("EXPLAIN QUERY PLAN " + sql).all(...params).map((row) => row.detail).join(" | "));
process.stdout.write(JSON.stringify({ runtime: process.versions.node, plans }));
`,
  );
  const child = spawnSync("node", [script, file, input], { encoding: "utf8" });
  if (child.status !== 0) throw new Error("node could not explain the statements: " + child.stderr);
  const node = JSON.parse(child.stdout) as { runtime: string; plans: string[] };
  expect(process.versions.bun).toBeDefined();
  expect(node.runtime).not.toBe(process.versions.bun);
  return distinct.map(({ sql }, n) => ({ sql, bun: here[n]!, node: node.plans[n]! }));
}

const ITEMS_IN_TURN =
  "SEARCH items USING COVERING INDEX items_page (sessionId=? AND turnId=? AND parentItemId=?";
const ITEMS_ACROSS =
  "SEARCH items USING COVERING INDEX items_session_page (sessionId=? AND parentItemId=?";
const SUB_AGENTS = "SEARCH items USING COVERING INDEX items_sub_agents (sessionId=? AND parentItemId=?";
const TURN_ROWS = "SEARCH turns USING INDEX turns_page (sessionId=?";
const PENDING = "SEARCH items USING INDEX items_summary_pending_v2 (sessionId=? AND turnId=?";
/** The model and sources beside each turn row: one lookup each by the whole key. */
const TURN_MODEL =
  " | CORRELATED SCALAR SUBQUERY 1 | SEARCH m USING INDEX sqlite_autoindex_turn_models_1 (sessionId=? AND turnId=?)" +
  " | CORRELATED SCALAR SUBQUERY 2 | SEARCH s USING INDEX sqlite_autoindex_turn_sources_1 (sessionId=? AND turnId=?)";
/** Every plan a page may run with: the index, and how far into it the search is constrained. */
const STEP_WALK =
  "SEARCH items USING INDEX items_page (sessionId=? AND turnId=? AND parentItemId=?)";
const EXPECTED = [
  // Turn pages: the first, a deep one in each direction, and the anchor of a cursor.
  TURN_ROWS + ")" + TURN_MODEL,
  TURN_ROWS + " AND (ordinal,turnId)<(?,?))" + TURN_MODEL,
  TURN_ROWS + " AND (ordinal,turnId)>(?,?))" + TURN_MODEL,
  "SEARCH turns USING COVERING INDEX turns_page (sessionId=? AND ordinal=?)",
  // The walk that places a summary's steps: types and states, in order, without a body.
  STEP_WALK,
  // Items of a turn or of a parent in a turn.
  ITEMS_IN_TURN + ")",
  ITEMS_IN_TURN + " AND (ordinal,ordinalInFrame,itemId)>(?,?,?))",
  ITEMS_IN_TURN + " AND (ordinal,ordinalInFrame,itemId)<(?,?,?))",
  ITEMS_IN_TURN + " AND ordinal=? AND ordinalInFrame=?)",
  // Items across turns.
  ITEMS_ACROSS + ")",
  ITEMS_ACROSS + " AND (ordinal,ordinalInFrame,itemId)>(?,?,?))",
  ITEMS_ACROSS + " AND (ordinal,ordinalInFrame,itemId)<(?,?,?))",
  ITEMS_ACROSS + " AND ordinal=? AND ordinalInFrame=?)",
  // Sub-agents alone, across turns and of a turn: never the steps between them.
  SUB_AGENTS + ")",
  SUB_AGENTS + " AND (ordinal,ordinalInFrame,itemId)>(?,?,?))",
  SUB_AGENTS + " AND (ordinal,ordinalInFrame,itemId)<(?,?,?))",
  SUB_AGENTS + " AND ordinal=? AND ordinalInFrame=?)",
  // A summary's candidates.
  PENDING + ")",
  "SEARCH items USING COVERING INDEX items_summary_reply (sessionId=? AND turnId=? AND parentItemId=? AND type=?)",
  "SEARCH items USING INDEX sqlite_autoindex_items_1 (sessionId=? AND turnId=? AND itemId=?)",
  // One body.
  "SEARCH items USING INTEGER PRIMARY KEY (rowid=?)",
];

test("every page of a 1,400-turn Session seeks in its index, in Bun and in Node", () => {
  // The journal holds the first turn; 1,400 turns and 16,800 items in all.
  const { db, file, dir, pages, statements, counts } = indexed(
    turnEvents(0).slice(0, 2),
    Array.from({ length: TURNS - 1 }, (_, n) => turnEvents(n + 1)),
  );
  expect(counts).toEqual([TURNS, TURNS * 12]);
  const base = { hostId: HOST, sessionId: ID };
  const turns = (params: object) =>
    ok("session-v2/turns/list", pages.turns({ ...base, ...params }, context));
  const items = (params: object) =>
    ok("session-v2/items/list", pages.items({ ...base, ...params }, context));
  /** `steps` pages on from the listing's start: a cursor deep inside it. */
  const deep = (
    list: (params: object) => { nextCursor?: string },
    params: object,
    steps: number,
  ) => {
    let page = list(params);
    for (let n = 1; n < steps; n++) page = list({ ...params, cursor: page.nextCursor });
    return page as { nextCursor: string; backwardsCursor: string };
  };

  // The first screen, and every view of a first and a deep page in both directions.
  const opened = ok(
    "session-v2/sessions/open",
    pages.open(
      { ...base, initialTurnsPage: { limit: 20 } },
      {
        ...context,
        session: entry(ID),
        pending: nothingPending,
      },
    ),
  );
  expect(opened.turns.length).toBe(20);
  expect(opened.turns[0]!.turnId).toBe(run(TURNS - 1));
  turns({ cursor: opened.backwardsCursor });
  for (const itemsView of ["notLoaded", "summary", "full"]) {
    for (const sortDirection of ["desc", "asc"]) {
      const middle = deep(turns, { itemsView, sortDirection, limit: 100 }, 7);
      turns({ itemsView, cursor: middle.nextCursor });
      turns({ itemsView, cursor: middle.backwardsCursor });
    }
  }
  // A rich turn's summary holds what is waiting inside its sub-agent.
  const rich = turns({ limit: 10 }).data.find((turn) => turn.turnId === run(1395))!;
  expect(rich.items!.map((item) => item.type)).toEqual([
    "userMessage",
    "approval",
    "notice",
    "agentMessage",
    "agentMessage",
  ]);

  // Items: one turn, one parent, every turn; first page, deep page, back again.
  const R = run(705);
  const filters = [
    { turnId: R },
    { turnId: R, parentItemId: "agent-705" },
    { parentItemId: "agent-705" },
    {},
    { type: "subAgent" },
  ];
  for (const filter of filters) {
    const second = deep(items, { ...filter, limit: 2 }, 2);
    items({ ...filter, cursor: second.nextCursor });
    items({ ...filter, cursor: second.backwardsCursor });
  }
  const far = deep(items, { limit: 200 }, 40);
  statements.length = 0;
  const next = items({ limit: 50, cursor: far.nextCursor });
  // 8,000 top-level items in: one anchor lookup, two key chunks, fifty bodies.
  const queries = statements.filter(({ sql }) => !sql.includes("projection_state"));
  expect(queries.length).toBe(1 + 2 + 50);
  const [anchor] = queries;
  expect(anchor!.sql).toContain("AS id FROM items");
  const place = db.get<{ ordinal: number; ordinalInFrame: number }>(
    "SELECT ordinal, ordinalInFrame FROM items WHERE sessionId = ? AND parentItemId IS NULL" +
      " ORDER BY ordinal, ordinalInFrame, itemId LIMIT 1 OFFSET 7999",
    [ID],
  )!;
  expect(anchor!.params).toEqual([ID, place.ordinal, place.ordinalInFrame]);
  const expectedNext = db.all<{ turnId: string; itemId: string }>(
    "SELECT turnId, itemId FROM items WHERE sessionId = ? AND parentItemId IS NULL" +
      " ORDER BY ordinal, ordinalInFrame, itemId LIMIT 50 OFFSET 8000",
    [ID],
  );
  expect(next.data.map(({ turnId, itemId }) => ({ turnId, itemId }))).toEqual(expectedNext);
  const back = items({ limit: 50, cursor: next.backwardsCursor });
  expect(back.data[0]).toEqual(next.data[0]!);
  expect(back.data[1]!.itemId).toBe(
    db.get<{ itemId: string }>(
      "SELECT itemId FROM items WHERE sessionId = ? AND parentItemId IS NULL" +
        " ORDER BY ordinal, ordinalInFrame, itemId LIMIT 1 OFFSET 7999",
      [ID],
    )!.itemId,
  );

  // Everything above, explained. Nothing sorts, nothing scans, and each search is
  // constrained as far into its index as the page needs, the anchor lookup included.
  statements.length = 0;
  pages.open({ ...base }, { ...context, session: opened.session, pending: opened.pending });
  turns({ cursor: opened.backwardsCursor });
  for (const itemsView of ["notLoaded", "summary", "full"])
    for (const sortDirection of ["desc", "asc"]) {
      const middle = deep(turns, { itemsView, sortDirection, limit: 100 }, 7);
      turns({ itemsView, cursor: middle.nextCursor });
      turns({ itemsView, cursor: middle.backwardsCursor });
    }
  for (const filter of filters) {
    const second = deep(items, { ...filter, limit: 2 }, 2);
    items({ ...filter, cursor: second.nextCursor });
    items({ ...filter, cursor: second.backwardsCursor });
  }
  items({ limit: 50, cursor: far.nextCursor });
  items({ limit: 50, cursor: next.backwardsCursor });
  const read = statements.filter(({ sql }) => !sql.includes("projection_state"));
  const explained = plans(db, file, dir, read);
  expect(explained.length).toBeGreaterThanOrEqual(20);
  for (const { sql, bun, node } of explained) {
    expect({ sql, plan: node }).toEqual({ sql, plan: bun });
    expect(bun).not.toContain("TEMP B-TREE");
    expect(bun).not.toContain("SCAN");
    expect(EXPECTED).toContain(bun);
  }
  expect([...new Set(explained.map(({ bun }) => bun))].sort()).toEqual([...EXPECTED].sort());

  // Every sub-agent of the Session, and not one of the steps between them.
  const agents = items({ type: "subAgent", limit: 200 });
  expect(agents.data.length).toBeGreaterThan(1);
  expect(agents.data.every((item) => item.type === "subAgent")).toBe(true);
  expect(pages.items({ ...base, type: "subAgent", cursor: far.nextCursor }, context)).toMatchObject(
    { status: "invalid" },
  );

  // The cursor anchors, by statement: found through the position, all of it.
  const anchors = explained.filter(({ sql }) => sql.includes(" AS id FROM "));
  // Turns, items with or without a turn, top-level or of a parent, and sub-agents alone.
  expect(anchors.length).toBe(6);
  const kinds = anchors.map(({ sql, bun }) =>
    [
      sql.includes("FROM turns") ? "turns" : sql.includes("turnId = ?") ? "turn" : "session",
      bun,
    ].join(": "),
  );
  expect([...new Set(kinds)].sort()).toEqual([
    "session: " + ITEMS_ACROSS + " AND ordinal=? AND ordinalInFrame=?)",
    "session: " + SUB_AGENTS + " AND ordinal=? AND ordinalInFrame=?)",
    "turn: " + ITEMS_IN_TURN + " AND ordinal=? AND ordinalInFrame=?)",
    "turns: SEARCH turns USING COVERING INDEX turns_page (sessionId=? AND ordinal=?)",
  ]);
  // Listings return keys from the index alone; no listing reads a body.
  for (const { sql, bun } of explained)
    if (sql.startsWith("SELECT rowid, ordinal") && !sql.includes("json_extract"))
      expect(bun).toContain("COVERING INDEX");
});

test("a steered summary seeks only messages across chunks in Bun and Node", () => {
  const runId = run(0);
  const { db, file, dir, pages, statements } = indexed([
    started(runId),
    { type: "session_user_message", text: "request", runId },
    ...Array.from({ length: 35 }, (_, n) => ({
      type: "steer_injected",
      runId,
      clientMessageId: "follow-up-" + n,
      text: "follow up",
    })),
    { type: "text_delta", text: "reply", runId },
  ]);
  const read = pages.turns({ hostId: HOST, sessionId: ID }, context);
  const [turn] = ok("session-v2/turns/list", read).data;
  expect(turn!.itemsView).toBe("summary");
  expect(turn!.items).toHaveLength(37);
  const explained = plans(
    db,
    file,
    dir,
    statements.filter(({ sql }) => sql.includes("type IN ('userMessage','agentMessage')")),
  );
  for (const runtime of ["bun", "node"] as const) {
    const searches = explained.map((plan) => plan[runtime]);
    expect(searches).toHaveLength(2);
    for (const detail of searches) {
      expect(detail).toContain("items_conversation (sessionId=? AND turnId=?");
      expect(detail).not.toContain("TEMP B-TREE");
    }
    expect(
      searches.some((detail) => detail.includes("(ordinal,ordinalInFrame,itemId)>(?,?,?)")),
    ).toBe(true);
  }
});

test("a summary with more waiting requests than one chunk continues in the same index", () => {
  const R = run(0);
  const { db, file, dir, pages, statements } = indexed([
    started(R),
    { type: "session_user_message", text: "request", runId: R },
    ...Array.from({ length: 70 }, (_, n) => ({
      type: "approval_requested",
      runId: R,
      requestId: "approve-" + String(n).padStart(2, "0"),
      toolName: "Bash",
      action: "run " + n,
    })),
  ]);
  const read = pages.turns({ hostId: HOST, sessionId: ID }, context);
  const [turn] = ok("session-v2/turns/list", read).data;
  expect(turn!.itemsView).toBe("summary");
  expect(turn!.items!.map((item) => item.type)).toEqual([
    "userMessage",
    ...Array(70).fill("approval"),
  ]);
  expect(turn!.items!.slice(1).map((item) => (item as { requestId: string }).requestId)).toEqual(
    Array.from({ length: 70 }, (_, n) => "approve-" + String(n).padStart(2, "0")),
  );
  const explained = plans(
    db,
    file,
    dir,
    statements.filter(({ sql }) => sql.includes("json_extract") && !sql.includes(" AS fact")),
  );
  expect(explained.map(({ bun }) => bun).sort()).toEqual([
    PENDING + " AND (ordinal,ordinalInFrame,itemId)>(?,?,?))",
    PENDING + ")",
  ]);
  for (const { bun, node } of explained) expect(node).toBe(bun);
});

test("summary seeks unfinished parent and child questions even without a waiting request", () => {
  const R = run(0);
  const { db, file, dir, pages, statements } = indexed([
    started(R),
    { type: "agent_start", agentId: "child", description: "task", runId: R },
    ...[undefined, "child"].map((agentId) => ({
      type: "tool_use_start",
      agentId,
      runId: R,
      toolCall: {
        id: "ask",
        toolName: "Declared",
        presentation: "question",
        args: { question: "choose" },
      },
    })),
    { type: "tool_use_start", runId: R, toolCall: { id: "ordinary", toolName: "Plain", args: {} } },
  ]);
  const [turn] = ok(
    "session-v2/turns/list",
    pages.turns({ hostId: HOST, sessionId: ID }, context),
  ).data;
  expect(turn!.items!.map((i) => [i.itemId, i.type, i.status])).toEqual([
    ["ask", "question", "inProgress"],
    ["child:ask", "question", "inProgress"],
  ]);
  const explained = plans(
    db,
    file,
    dir,
    statements.filter(({ sql }) => sql.includes("json_extract") && !sql.includes(" AS fact")),
  );
  expect(explained.length).toBeGreaterThan(0);
  for (const { bun, node } of explained) {
    expect(bun).toContain(PENDING);
    expect(node).toBe(bun);
  }
});

test("reopening an index rebuilds a waiting-only lookup over the existing rows", () => {
  const h = home();
  session(h, ID).write([
    started(run(0)),
    {
      type: "tool_use_start",
      runId: run(0),
      toolCall: {
        id: "ask",
        toolName: "Declared",
        presentation: "question",
        args: { question: "choose" },
      },
    },
  ]);
  const { index, db } = reader(h);
  expect(index.project(ID).status).toBe("ok");
  db.exec(`DROP INDEX IF EXISTS items_summary_pending;
 DROP INDEX IF EXISTS items_summary_pending_v2;
 CREATE INDEX items_summary_pending ON items(sessionId,turnId,ordinal,ordinalInFrame,itemId) WHERE status='waiting'`);
  const reopened = openSessionHistoryDatabase(h.v2);
  try {
    expect(
      reopened.all(
        "SELECT itemId FROM items INDEXED BY items_summary_pending_v2 WHERE (type IN ('question','approval') AND status='waiting') OR (type='question' AND status='inProgress') OR (type='notice' AND parentItemId IS NULL AND json_extract(json,'$.level')='error')",
      ),
    ).toEqual([{ itemId: "ask" }]);
  } finally {
    reopened.close();
  }
});

test("all change seeks including mid-frame continuations use their own covering index", () => {
  const runId = run(0);
  const { db, file, dir, pages, statements } = indexed([
    started(runId),
    { type: "tool_use_start", toolCall: { id: "gone", toolName: "Read", args: {} }, runId },
    { type: "tombstone", messageId: "gone", runId },
    blocks(runId, "many", 36),
    ...turnEvents(1),
  ]);
  const base = { hostId: HOST, sessionId: ID };
  const { incarnation } = ok(
    "session-v2/sessions/open",
    pages.open(base, { ...context, session: entry(ID), pending: nothingPending }),
  );
  for (const analyzed of [false, true]) {
    if (analyzed) db.exec("ANALYZE");
    statements.length = 0;
    let since: number | string = 0;
    for (let i = 0; i < 60; i++) {
      const page: SessionV3Result<"session-v2/sessions/changes"> = ok(
        "session-v2/sessions/changes",
        pages.changes({ ...base, incarnation, since, limit: 1 }, context),
      );
      if (page.reset) throw Error("unexpected reset");
      since = page.next;
      if (!page.more) break;
    }
    expect(typeof since).toBe("number");
    const observed = plans(
      db,
      file,
      dir,
      statements.filter((q) => !q.sql.includes("projection_state")),
    );
    for (const { sql, bun, node } of observed) {
      for (const detail of [bun, node]) {
        expect(detail, sql).toStartWith("SEARCH ");
        expect(detail, sql).not.toContain("TEMP");
        if (!sql.includes("ORDER BY"))
          expect(detail, sql).toContain("INTEGER PRIMARY KEY (rowid=?)");
      }
    }
    for (const [table, index, ordinal] of [
      ["turns", "turns_changes", "updatedOrdinal"],
      ["items", "items_changes", "updatedOrdinal"],
      ["removed_items", "removed_changes", "removedOrdinal"],
    ]) {
      const seeks = observed.filter(
        (q) => q.sql.includes("FROM " + table + " WHERE") && q.sql.includes("ORDER BY"),
      );
      expect(seeks.some((q) => q.sql.includes(ordinal + " > ?"))).toBe(true);
      expect(seeks.some((q) => q.sql.includes("(" + ordinal + ", turnId"))).toBe(true);
      for (const { sql, bun, node } of seeks)
        for (const detail of [bun, node]) {
          expect(detail, sql).toContain("USING COVERING INDEX " + index + " (sessionId=? AND ");
          expect(detail, sql).toContain(ordinal);
        }
    }
    console.log(JSON.stringify({ analyzed, changesPlans: observed }));
  }
});
