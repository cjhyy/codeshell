/**
 * Test support for the history page readers. Not part of the Host's behaviour.
 *
 *   afterEach(cleanupHistoryFixtures);
 *   const h = home();
 *   const s = session(h, "id");          // a real Session and its real journal writer
 *   s.write(plainTurn(0));
 *   const { pages, statements, db } = reader(h);   // the production reader, statements recorded
 *   const page = turnsPage(pages, { sessionId: s.id });   // schema, size and 1 MiB checked
 *   expect(page.data).toEqual(expectedTurns(reference(h, s.id), "summary"));
 *
 * Synthetic placeholder data only: no real paths, prompts or usage figures.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import {
  foldHistoryEvent,
  readPublishedOutputStream,
  SessionOutputJournal,
} from "@cjhyy/code-shell-core/internal";
import {
  sqliteDriver,
  type SqlValue,
  type StorageDatabase,
} from "@cjhyy/code-shell-core/internal/storage";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  listTurns,
  sessionItemLimits as limits,
  sessionV3,
  stepFact,
  stepGroups,
  stepIndex,
  summarizeTurn,
  summaryAgent,
  type FoldSnapshot,
  type ItemsView,
  type SessionDirectoryEntry,
  type SessionItem,
  type SessionTurn,
  type SessionV3Params,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionHistoryIndex } from "./session-history-index.js";
import { SessionHistoryPages, type HistoryRead } from "./session-history-pages.js";

const directories: string[] = [];
const closers: (() => void)[] = [];
/** Closes every index and removes every home this module made. Call after each test. */
export function cleanupHistoryFixtures(): void {
  for (const close of closers.splice(0)) close();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
}

export const HOST = "host-1";
export const context = { hostId: HOST, access: "device:one" };
export const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
export const MiB = 1024 * 1024;

export function home() {
  const dir = fs.mkdtempSync(join(tmpdir(), "codeshell-history-pages-"));
  directories.push(dir);
  const root = join(dir, "sessions");
  fs.mkdirSync(root);
  return { dir, root, v2: join(dir, "session-v2") };
}
export type Home = ReturnType<typeof home>;

/** Publishes through the real writer; each run is its own owner. */
export function session(h: Home, id: string) {
  const manager = new SessionManager(h.root);
  const created = manager.create(h.root, "fixture-model", "fixture", id);
  let owner: string | undefined;
  let writer: SessionOutputJournal | undefined;
  const s = {
    id,
    directory: join(h.root, id),
    journal: join(h.root, id, "output-journal.jsonl"),
    write(events: readonly object[]): void {
      for (const event of events as Record<string, unknown>[]) {
        const runId = event.runId as string | undefined;
        if (!writer || runId !== owner) {
          owner = runId;
          if (runId !== undefined) manager.startSessionRun(created.state, runId);
          writer = new SessionOutputJournal(h.root, id, runId ?? { kind: "host", id: "fixture" });
        }
        writer.append(event as StreamEvent);
      }
    },
  };
  return s;
}

/** The journal position each reference was folded up to. */
const heads = new WeakMap<FoldSnapshot, number>();
/** The reference: the journal read from its start and folded in memory by core. */
export function reference(h: Home, id: string): FoldSnapshot {
  const state = createFoldState(id);
  const snapshot = createFoldSnapshot();
  const read = readPublishedOutputStream(h.root, id, {}, (entry) => {
    heads.set(snapshot, entry.through.sequence);
    const { ops } = foldHistoryEvent(state, {
      event: entry.event,
      ordinal: entry.through.sequence,
    });
    applyFoldOps(snapshot, ops);
  });
  if (read.status !== "ok") throw new Error(`reference read ${read.status}`);
  return snapshot;
}

/** The production reader over a real index, with every statement it runs recorded. */
export function reader(h: Home) {
  const statements: { sql: string; params: readonly SqlValue[] }[] = [];
  let connection: StorageDatabase | undefined;
  const index = new SessionHistoryIndex(h.v2, h.root, {
    driver: () => (file, readOnly) => {
      const db = (connection = sqliteDriver()!(file, readOnly));
      for (const method of ["all", "get"] as const) {
        const run = db[method].bind(db) as (sql: string, params?: readonly SqlValue[]) => any;
        (db as any)[method] = (sql: string, params: readonly SqlValue[] = []) => {
          statements.push({ sql, params });
          return run(sql, params);
        };
      }
      return db;
    },
  });
  closers.push(() => index.close());
  statements.length = 0;
  return { index, pages: new SessionHistoryPages(index), statements, db: connection! };
}

export const entry = (sessionId: string): SessionDirectoryEntry => ({
  hostId: HOST,
  projectId: "project-1",
  sessionId,
  kind: "work",
  source: { runtime: "native", origin: "desktop" },
  title: "Synthetic",
  titleSource: "generated",
  createdAt: 1,
  lastActivityAt: 2,
  runState: "idle",
  settings: {},
  effective: {},
  pendingQuestions: 0,
  pendingApprovals: 0,
});
export const nothingPending = { questions: [], approvals: [] };

export type Method = "session-v2/sessions/open" | "session-v2/turns/list" | "session-v2/items/list";
/** A successful read: valid under the real v3 schema, measured exactly, inside one page. */
export function ok<T>(method: Method, read: HistoryRead<T>): T {
  if (read.status !== "ok") throw new Error("read failed: " + JSON.stringify(read));
  sessionV3[method].result.parse(read.result);
  assert.equal(read.bytes, Buffer.byteLength(JSON.stringify(read.result)));
  const envelope = { jsonrpc: "2.0", id: "r".repeat(256), result: read.result };
  assert.ok(Buffer.byteLength(JSON.stringify(envelope)) <= limits.pageBytes, "page over 1 MiB");
  return read.result;
}
export type Pages = SessionHistoryPages;
export type TurnsParams = Omit<SessionV3Params<"session-v2/turns/list">, "hostId">;
export type ItemsParams = Omit<SessionV3Params<"session-v2/items/list">, "hostId">;
export const turnsPage = (pages: Pages, params: TurnsParams, at = context) =>
  ok("session-v2/turns/list", pages.turns({ hostId: HOST, ...params }, at));
export const itemsPage = (pages: Pages, params: ItemsParams, at = context) =>
  ok("session-v2/items/list", pages.items({ hostId: HOST, ...params }, at));
export const openPage = (pages: Pages, sessionId: string, initialTurnsPage?: object) =>
  ok(
    "session-v2/sessions/open",
    pages.open(
      { hostId: HOST, sessionId, ...(initialTurnsPage ? { initialTurnsPage } : {}) },
      { ...context, session: entry(sessionId), pending: nothingPending },
    ),
  );

/** Follows `nextCursor` to the end. Every page but the last is non-empty. */
export function everyTurn(
  pages: Pages,
  params: TurnsParams,
  limitOf = (_page: number) => params.limit,
) {
  const data = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 10_000; page++) {
    const result = turnsPage(pages, { ...params, limit: limitOf(page), ...(cursor && { cursor }) });
    for (const turn of result.data) {
      assert.ok(!seen.has(turn.turnId), "a turn was listed twice");
      seen.add(turn.turnId);
    }
    data.push(...result.data);
    if (!result.nextCursor) return data;
    assert.ok(result.data.length > 0, "an empty page with a cursor to follow");
    cursor = result.nextCursor;
  }
  throw new Error("the listing never ended");
}
export function everyItem(
  pages: Pages,
  params: ItemsParams,
  limitOf = (_page: number) => params.limit,
) {
  const data: SessionItem[] = [];
  const seen = new Set<string>();
  let cursor = params.cursor;
  for (let page = 0; page < 10_000; page++) {
    const result = itemsPage(pages, { ...params, limit: limitOf(page), ...(cursor && { cursor }) });
    for (const key of ids(result.data)) {
      assert.ok(!seen.has(key), "an item was listed twice");
      seen.add(key);
    }
    data.push(...result.data);
    if (!result.nextCursor) return data;
    assert.ok(result.data.length > 0, "an empty page with a cursor to follow");
    cursor = result.nextCursor;
  }
  throw new Error("the listing never ended");
}
/** Every top-level item the production v3 reader returns for a Session in `root`, a real
 * sessions directory written by someone else. The index lives in a fresh home. */
export function hostItems(root: string, sessionId: string): SessionItem[] {
  return everyItem(reader({ ...home(), root }).pages, { sessionId });
}
export const ids = (items: readonly { turnId: string; itemId: string }[]) =>
  items.map((item) => `${item.turnId}/${item.itemId}`);

export const started = (runId: string) => ({
  type: "session_started",
  sessionId: "s",
  promptTokens: 0,
  runId,
  timestamp: 1000,
});
export const user = (runId: string, text: string) => ({
  type: "session_user_message",
  text,
  runId,
});
export const say = (runId: string, text: string, agentId?: string) => ({
  type: "text_delta",
  text,
  runId,
  ...(agentId ? { agentId } : {}),
});
export const call = (runId: string, id: string, agentId?: string) => ({
  type: "tool_use_start",
  toolCall: {
    id,
    toolName: "Bash",
    args: { command: "echo " + id },
    presentation: "commandExecution",
  },
  runId,
  ...(agentId ? { agentId } : {}),
});
export const result = (runId: string, id: string, text: string, agentId?: string) => ({
  type: "tool_result",
  result: { id, toolName: "Bash", result: text },
  runId,
  ...(agentId ? { agentId } : {}),
});
export const done = (runId: string, text?: string) => ({
  type: "turn_complete",
  reason: "completed",
  runId,
  timestamp: 2000,
  ...(text === undefined ? {} : { text }),
});
export const blocks = (runId: string, itemId: string, count: number, agentId?: string) => ({
  type: "assistant_message",
  message: {
    role: "assistant",
    content: Array.from({ length: count }, (_, n) => ({ type: "text", text: "block " + n })),
  },
  itemSource: { channel: "fileTracker", itemId },
  runId,
  ...(agentId ? { agentId } : {}),
});
export const run = (n: number) => "run-" + String(n).padStart(3, "0");
/** Four top-level items. The tool call id is the same in every turn on purpose. */
export const plainTurn = (n: number) => [
  started(run(n)),
  user(run(n), "request " + n),
  say(run(n), "working " + n),
  call(run(n), "call"),
  result(run(n), "call", "output " + n),
  say(run(n), "done " + n),
  done(run(n), "done " + n),
];
/** A running turn: a sub-agent with children, waiting requests at both levels, an error. */
export const RICH = "run-rich";
export const richTurn = () => [
  started(RICH),
  user(RICH, "rich request"),
  { type: "agent_start", agentId: "agent-a", description: "task", runId: RICH },
  say(RICH, "child text", "agent-a"),
  call(RICH, "child-call", "agent-a"),
  result(RICH, "child-call", "child output", "agent-a"),
  {
    type: "approval_requested",
    runId: RICH,
    agentId: "agent-a",
    requestId: "approve-child",
    toolName: "Bash",
    action: "run a child command",
  },
  {
    type: "approval_requested",
    runId: RICH,
    requestId: "approve-top",
    toolName: "Bash",
    action: "run",
  },
  { type: "error", error: "top-level failure", runId: RICH },
  call(RICH, "top-call"),
  result(RICH, "top-call", "top output"),
  say(RICH, "partial reply"),
];

/** A key listing of a turn's or a parent's items, as opposed to a summary's few candidates. */
export const listsItems = ({ sql }: { sql: string }) =>
  sql.startsWith("SELECT rowid, ordinal, ordinalInFrame, itemId FROM items") &&
  !sql.includes("json_extract");

export const expectedTurn = (
  snapshot: FoldSnapshot,
  turnId: string,
  view: ItemsView,
): SessionTurn => {
  const { items, ...turn } = listTurns(snapshot).find((row) => row.turnId === turnId)!;
  if (view === "notLoaded") return { ...turn, itemsView: view };
  if (view === "full") return { ...turn, items, itemsView: view };
  const summary = summarizeTurn(snapshot, turnId);
  const replies = summary.filter((item) => item.type === "agentMessage");
  const steps = stepIndex(
    expectedGroups(items),
    items.filter((item) => item.type === "subAgent").map(summaryAgent),
    heads.get(snapshot)!,
    replies.length < (turn.stats.byType.agentMessage ?? 0) ? replies[0] : undefined,
  );
  return { ...turn, ...(steps && { steps }), items: summary, itemsView: view };
};
/** A group's time runs from its first member to its last one, once that has ended. */
function expectedGroups(items: SessionItem[]) {
  const last = new Map<object, SessionItem>();
  const groups = stepGroups(
    items.map((item) => ({ ...item, fact: stepFact(item), item })),
    (group, row) => last.set(group, row.item),
  );
  for (const group of groups) {
    delete group.completedAt;
    const end = last.get(group)!.completedAt;
    if (end && !group.open) group.completedAt = end;
  }
  return groups;
}
export const expectedTurns = (
  snapshot: FoldSnapshot,
  view: ItemsView,
  direction: "asc" | "desc" = "desc",
): SessionTurn[] => {
  const turns = listTurns(snapshot).map((turn) => expectedTurn(snapshot, turn.turnId, view));
  return plain(direction === "desc" ? turns.reverse() : turns);
};

/**
 * What a listing without `turnId` returns: every turn's top-level items by
 * first position. Late work attributed to an earlier turn comes where it
 * appeared, not with that turn's other items.
 */
export const topLevelAcrossTurns = (snapshot: FoldSnapshot): SessionItem[] =>
  listTurns(snapshot)
    .flatMap((turn) => turn.items)
    .sort((a, b) => a.ordinal - b.ordinal || a.ordinalInFrame - b.ordinalInFrame);

export const turnDiff = (runId: string, files: object[]) => ({
  type: "turn_diff",
  turnId: runId,
  runId,
  cwd: "workspace",
  files,
  trackedPaths: [],
  toolCallIds: [],
  omissions: [],
  complete: true,
});
/** A turn whose top-level items are a user message, `count` command results and a reply. */
export const outputTurn = (n: number, count: number, output: string) => [
  started(run(n)),
  user(run(n), "request " + n),
  ...Array.from({ length: count }, (_, k) => [
    call(run(n), "call-" + k),
    result(run(n), "call-" + k, output),
  ]).flat(),
  say(run(n), "done " + n),
  done(run(n), "done " + n),
];
export const views = (turns: { turnId: string; itemsView?: string }[]) =>
  turns.map((turn) => [turn.turnId, turn.itemsView]);
