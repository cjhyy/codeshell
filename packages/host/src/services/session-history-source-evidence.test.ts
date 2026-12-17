import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { readPublishedOutputStream, SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import { SessionHistoryIndex } from "./session-history-index.js";
import { SESSION_HISTORY_FILE } from "./session-history-store.js";
import { createSessionHistoryWorker } from "./session-history-worker.js";
import { SessionV2Directory } from "./session-v2-directory.js";

const sessionId = "source-evidence";
const projectId = "project";
const rootId = "root";
const runId = "run";
const body = "synthetic private message";
const head = "output-journal-head.json";
const segments = "output-journal-segments.json";
const archive = "history-archive.jsonl";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "history-source-evidence-")));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const sessions = join(home, "sessions");
  const cwd = join(home, "workspace");
  const v2 = join(home, "session-v2");
  mkdirSync(sessions);
  mkdirSync(cwd);
  const directory = new SessionV2Directory(v2, sessions);
  cleanups.push(() => directory.close());
  const index = new SessionHistoryIndex(v2, sessions);
  cleanups.push(() => index.close());
  const worker = createSessionHistoryWorker(v2, sessions);
  cleanups.push(() => worker.close());

  const manager = new SessionManager(sessions);
  const { state } = manager.create(cwd, "fixture-model", "fixture", sessionId);
  manager.saveStateOrUpdateFields(state, { project: { projectId, mainRootId: rootId } });
  expect(directory.register({ sessionId, projectId, createdAt: state.startedAt })).toBe(true);
  const params = { hostId: directory.hostId, sessionId };
  const identity = directory.historyIdentity({ ...params, projectId }, [rootId], cwd);
  if (!identity) throw new Error("Missing registration");
  const context = { ...params, access: "device:fixture", expectedCoverageIdentity: identity };
  const items = () => worker.read({ read: "items/list", params, context });
  const project = () => index.project(sessionId, identity);

  function rows() {
    const db = sqliteDriver()!(join(v2, SESSION_HISTORY_FILE), true);
    try {
      return Object.fromEntries(
        ["turns", "items", "removed_items", "projection_state"].map((table) => [
          table,
          db.all(`SELECT * FROM ${table} WHERE sessionId = ? ORDER BY rowid`, [sessionId]),
        ]),
      );
    } finally {
      db.close();
    }
  }

  function publish() {
    manager.startSessionRun(state, runId);
    const journal = new SessionOutputJournal(sessions, sessionId, runId);
    journal.append({
      type: "session_user_message",
      runId,
      sessionId,
      text: body,
      clientMessageId: "m",
    });
    const source = readPublishedOutputStream(sessions, sessionId, {}, () => {});
    expect(source).toMatchObject({
      status: "ok",
      coverageIdentity: identity,
      published: { sequence: 1 },
      events: 1,
    });
    expect(project()).toMatchObject({ status: "ok", watermark: 1, events: 1, rebuilt: true });
    const before = rows();
    expect(before.turns).toHaveLength(1);
    expect(before.items).toHaveLength(1);
    expect(JSON.stringify(before.items)).toContain(body);
    expect(before.projection_state).toHaveLength(1);
    return before;
  }

  return { home, sessions, index, identity, items, project, rows, publish };
}

type State = Record<string, unknown>;
type Fault =
  | "journal missing"
  | "identity missing"
  | "both missing"
  | { onlyField: (state: State) => State }
  | { onlyFile: string; dangling?: boolean };

// Keep the original bytes and file identities so the same verified position can resume.
function withDamage<T>(f: ReturnType<typeof fixture>, fault: Fault, read: () => T): T {
  const live = join(f.sessions, sessionId);
  const path = join(live, "state.json");
  const bytes = readFileSync(path);
  const state: State = JSON.parse(bytes.toString("utf8"));
  const restore: (() => void)[] = [];
  function park(name: string) {
    renameSync(join(live, name), join(f.home, name));
    restore.push(() => renameSync(join(f.home, name), join(live, name)));
  }
  try {
    if (fault !== "identity missing") park("output-journal.jsonl");
    if (fault !== "journal missing") delete state.outputJournalIdentity;
    if (typeof fault === "object") {
      const keep = "onlyField" in fault ? fault.onlyField(state) : {};
      delete state.outputJournalBinding;
      delete state.outputJournalHead;
      delete state.outputJournalStorage;
      Object.assign(state, keep);
      if (!("onlyFile" in fault) || fault.onlyFile !== head) park(head);
      if ("onlyFile" in fault && fault.onlyFile !== head) {
        const file = join(live, fault.onlyFile);
        if (fault.dangling) symlinkSync("missing-target", file);
        else writeFileSync(file, "", { flag: "wx" });
        restore.push(() => rmSync(file));
      }
    }
    if (fault !== "journal missing") writeFileSync(path, JSON.stringify(state));
    return read();
  } finally {
    writeFileSync(path, bytes);
    for (const undo of restore.reverse()) undo();
  }
}

const cases: [string, Fault][] = [
  ["journal missing", "journal missing"],
  ["identity missing", "identity missing"],
  ["journal and identity missing", "both missing"],
  ["binding alone", { onlyField: ({ outputJournalBinding }) => ({ outputJournalBinding }) }],
  ["head pin alone", { onlyField: ({ outputJournalHead }) => ({ outputJournalHead }) }],
  ["invalid binding", { onlyField: () => ({ outputJournalBinding: null }) }],
  ["invalid head pin", { onlyField: () => ({ outputJournalHead: false }) }],
  ["invalid storage pin", { onlyField: () => ({ outputJournalStorage: null }) }],
  ["default watermark alone", { onlyFile: head }],
  ["segment manifest alone", { onlyFile: segments }],
  ["history archive alone", { onlyFile: archive }],
  ["dangling archive symlink", { onlyFile: archive, dangling: true }],
];

for (const [name, fault] of cases) {
  test(`damaged output preserves the verified index: ${name}`, () => {
    const f = fixture();
    const before = f.publish();
    let consumed = 0;
    let queried = 0;
    const { source, result, during } = withDamage(f, fault, () => {
      const source = readPublishedOutputStream(f.sessions, sessionId, {}, () => consumed++);
      const result = f.index.read(sessionId, () => queried++, f.identity);
      return { source, result, during: f.rows() };
    });
    const resumed = f.project();
    expect({ source, result, items: during.items.length, resumed }).toMatchObject({
      source: { status: "damaged" },
      result: { status: "damaged" },
      items: 1,
      resumed: { status: "ok", watermark: 1, events: 0, bytesRead: 0, rebuilt: false },
    });
    expect(source).not.toHaveProperty("coverageIdentity");
    expect(source).not.toHaveProperty("journalIdentity");
    expect(source).not.toHaveProperty("incarnation");
    expect({ consumed, queried }).toEqual({ consumed: 0, queried: 0 });
    expect(JSON.stringify([source, result])).not.toContain(body);
    expect(during).toEqual(before);
    expect(f.rows()).toEqual(before);
  });
}

test("a registered worker read refuses a lost journal and identity without losing its rows", () => {
  const f = fixture();
  const before = f.publish();
  const shown = { status: "ok", result: { data: [{ itemId: "m", text: { text: body } }] } };
  expect(f.items()).toMatchObject(shown);
  const failed = withDamage(f, "both missing", f.items);
  expect(failed).toEqual({ status: "sourceFailed", cause: "damaged" });
  expect(f.rows()).toEqual(before);
  expect(f.project()).toMatchObject({ status: "ok", events: 0, bytesRead: 0, rebuilt: false });
  expect(f.items()).toMatchObject(shown);
});

test("a registered Session with no publication evidence can still be empty", () => {
  const f = fixture();
  expect(readPublishedOutputStream(f.sessions, sessionId, {}, () => {}).status).toBe("absent");
  expect(f.project().status).toBe("empty");
  expect(f.items()).toEqual({ status: "empty" });
});
