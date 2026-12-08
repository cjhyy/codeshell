import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { acquireFileLock, acquireLockOnPath } from "@cjhyy/code-shell-core/internal";
import {
  APPROVAL_LOG_MAX_RECORDS,
  APPROVAL_LOG_RETENTION_MS,
  type ApprovalLogEntry,
  type ApprovalLogRecord,
} from "../../shared/approval-log.js";
import {
  appendApprovalLog,
  approvalLogFile,
  approvalLogOperations,
  importLegacyApprovals,
  kernelDecisionLog,
  listApprovalLog,
  runApprovalLog,
} from "./approval-log.js";

const roots: string[] = [];
/** A sessions root inside a private temporary directory (the log sits beside it). */
function sessionsRoot() {
  const parent = mkdtempSync(join(tmpdir(), "approval-log-"));
  roots.push(parent);
  const root = join(parent, "sessions");
  mkdirSync(root);
  return root;
}
/** Where core keeps a root's own state (packages/core/src/storage/database.ts). */
function stateContainer(root: string) {
  const real = realpathSync(root);
  const key = createHash("sha256").update(basename(real)).digest("hex");
  return join(dirname(real), ".codeshell-state", key);
}
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
const permit = () => new Int32Array(new SharedArrayBuffer(4));
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 9, 12);

function entry(patch: Partial<ApprovalLogEntry> = {}): ApprovalLogEntry {
  return {
    at: NOW - 1_000,
    result: "approved",
    via: { kind: "desktop" },
    sessionId: "session-1",
    toolName: "Bash",
    summary: "git status",
    ...patch,
  };
}
const file = (root: string) => approvalLogFile(root);
const stored = (root: string) =>
  JSON.parse(readFileSync(file(root), "utf8")) as { version: number; records: unknown[] };
function writeLog(root: string, contents: string) {
  mkdirSync(dirname(file(root)), { recursive: true });
  writeFileSync(file(root), contents);
}
function seed(root: string, records: unknown[]) {
  writeLog(root, JSON.stringify({ version: 1, records }));
}
function record(index: number, at: number): ApprovalLogRecord {
  return { ...entry({ at }), id: `seed-${String(index).padStart(5, "0")}` };
}

describe("approval log storage", () => {
  test("appends and lists decisions newest first with every field intact", () => {
    const root = sessionsRoot();
    const answered = entry({
      at: NOW - 10,
      result: "answered",
      via: { kind: "im", channel: "wechat" },
      toolName: "__ask_user__",
      summary: "Which branch?",
      answer: "main",
    });
    const denied = entry({
      at: NOW - 20,
      result: "denied",
      via: { kind: "phone", device: "iPhone" },
      runtime: "codex",
      requestId: "request-7",
      cwd: "/work/project",
      reason: "not now",
    });
    const remembered = entry({ at: NOW - 30, scope: "project", pathScope: "dir" });
    const { ids } = appendApprovalLog(root, { records: [denied, answered] }, permit(), NOW);
    appendApprovalLog(root, { records: [remembered] }, permit(), NOW);
    expect(ids).toHaveLength(2);
    expect(stored(root).version).toBe(1);
    const page = listApprovalLog(root, {}, NOW);
    expect(page.unreadable).toBe(0);
    expect(page.next).toBeUndefined();
    expect(page.records).toEqual([
      { ...answered, id: ids[1]! },
      { ...denied, id: ids[0]! },
      { ...remembered, id: expect.any(String) },
    ]);
  });

  test("an empty or missing log lists nothing and is not created by reading", () => {
    const root = sessionsRoot();
    expect(listApprovalLog(root, {}, NOW)).toEqual({ records: [], unreadable: 0 });
    expect(existsSync(file(root))).toBe(false);
  });

  test("pages with a before cursor and filters by place and result", () => {
    const root = sessionsRoot();
    const entries = [
      entry({ at: NOW - 1, via: { kind: "phone" } }),
      entry({ at: NOW - 2, result: "denied" }),
      entry({ at: NOW - 3, via: { kind: "im" }, result: "denied" }),
      entry({ at: NOW - 3 }),
      entry({ at: NOW - 4 }),
    ];
    appendApprovalLog(root, { records: entries }, permit(), NOW);
    const first = listApprovalLog(root, { limit: 2 }, NOW);
    expect(first.records.map((row) => row.at)).toEqual([NOW - 1, NOW - 2]);
    expect(first.next).toEqual({ at: NOW - 2, id: first.records[1]!.id });
    const second = listApprovalLog(root, { limit: 2, before: first.next }, NOW);
    expect(second.records.map((row) => row.at)).toEqual([NOW - 3, NOW - 3]);
    const third = listApprovalLog(root, { limit: 2, before: second.next }, NOW);
    expect(third.records.map((row) => row.at)).toEqual([NOW - 4]);
    expect(third.next).toBeUndefined();
    const seen = [...first.records, ...second.records, ...third.records].map((row) => row.id);
    expect(new Set(seen).size).toBe(5);
    expect(listApprovalLog(root, { via: "phone" }, NOW).records).toHaveLength(1);
    expect(listApprovalLog(root, { result: "denied" }, NOW).records).toHaveLength(2);
    expect(
      listApprovalLog(root, { via: "im", result: "denied" }, NOW).records.map((row) => row.at),
    ).toEqual([NOW - 3]);
  });

  test("a skipped model question is kept, and listed by its own result", () => {
    const root = sessionsRoot();
    const skipped = entry({ result: "skipped", toolName: "__ask_user__", summary: "Ship?" });
    appendApprovalLog(root, { records: [skipped, entry({ at: NOW - 5 })] }, permit(), NOW);
    expect(listApprovalLog(root, { result: "skipped" }, NOW).records).toEqual([
      { ...skipped, id: expect.any(String) },
    ]);
  });

  test("each write drops decisions older than 90 days, and reads never show them", () => {
    const root = sessionsRoot();
    const old = entry({ at: NOW - APPROVAL_LOG_RETENTION_MS - 1 });
    const edge = entry({ at: NOW - APPROVAL_LOG_RETENTION_MS });
    seed(root, [
      { ...old, id: "old" },
      { ...edge, id: "edge" },
    ]);
    expect(listApprovalLog(root, {}, NOW).records.map((row) => row.id)).toEqual(["edge"]);
    expect(stored(root).records).toHaveLength(2);
    appendApprovalLog(root, { records: [entry()] }, permit(), NOW);
    const ids = stored(root).records.map((row) => (row as { id: string }).id);
    expect(ids).toHaveLength(2);
    expect(ids).toContain("edge");
    expect(ids).not.toContain("old");
    // Later, the same write rule retires what has since aged out.
    appendApprovalLog(root, { records: [entry({ at: NOW + DAY })] }, permit(), NOW + DAY);
    expect(stored(root).records.map((row) => (row as { id: string }).id)).not.toContain("edge");
  });

  test("each write keeps only the newest 5,000 decisions", () => {
    const root = sessionsRoot();
    seed(
      root,
      Array.from({ length: APPROVAL_LOG_MAX_RECORDS }, (_, i) => record(i, NOW - DAY + i)),
    );
    const { ids } = appendApprovalLog(root, { records: [entry({ at: NOW })] }, permit(), NOW);
    const rows = stored(root).records as ApprovalLogRecord[];
    expect(rows).toHaveLength(APPROVAL_LOG_MAX_RECORDS);
    expect(rows.map((row) => row.id)).toContain(ids[0]!);
    expect(rows.map((row) => row.id)).not.toContain("seed-00000");
    expect(rows.map((row) => row.id)).toContain("seed-00001");
  });

  test("entries this version cannot read are skipped by reads and kept by writes", () => {
    const root = sessionsRoot();
    const newer = { ...entry({ at: NOW - 5 }), id: "newer", via: { kind: "web" } };
    const extra = { ...entry({ at: NOW - 6 }), id: "extra", origin: "tomorrow's field" };
    seed(root, [
      "junk",
      null,
      { at: "yesterday" },
      newer,
      extra,
      { ...entry({ at: NOW - 7 }), id: "good" },
    ]);
    const page = listApprovalLog(root, {}, NOW);
    expect(page.records.map((row) => row.id)).toEqual(["good"]);
    expect(page.unreadable).toBe(5);
    appendApprovalLog(root, { records: [entry()] }, permit(), NOW);
    const rows = stored(root).records;
    expect(rows).toContainEqual(newer);
    expect(rows).toContainEqual(extra);
    expect(rows).toHaveLength(7);
    expect(listApprovalLog(root, {}, NOW).unreadable).toBe(5);
  });

  test("a log it cannot read is never overwritten", () => {
    for (const contents of ["{not json", JSON.stringify({ version: 2, records: [] }), "[]"]) {
      const root = sessionsRoot();
      writeLog(root, contents);
      expect(() => appendApprovalLog(root, { records: [entry()] }, permit(), NOW)).toThrow();
      expect(() =>
        importLegacyApprovals(root, { entries: [legacy("deny", 1)] }, permit(), NOW),
      ).toThrow();
      expect(() => listApprovalLog(root, {}, NOW)).toThrow();
      expect(readFileSync(file(root), "utf8")).toBe(contents);
    }
  });

  test("keeps its file beside the sessions root, in core's container for it, private to the user", () => {
    const root = sessionsRoot();
    appendApprovalLog(root, { records: [entry()] }, permit(), NOW);
    // Nothing appears in the root, where every entry is taken for a session.
    expect(readdirSync(root)).toEqual([]);
    const container = stateContainer(root);
    expect(file(root)).toBe(join(container, "approval-log", "approvals-v1.json"));
    // The container holds the log's directory and nothing left over from a write.
    expect(readdirSync(container)).toEqual(["approval-log"]);
    for (const directory of [dirname(container), container, dirname(file(root))])
      expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(file(root)).mode & 0o777).toBe(0o600);
  });

  test("sessions roots that share a parent keep logs of their own", () => {
    const one = sessionsRoot();
    const two = join(dirname(one), "sessions-2");
    mkdirSync(two);
    appendApprovalLog(one, { records: [entry({ summary: "one" })] }, permit(), NOW);
    appendApprovalLog(two, { records: [entry({ summary: "two" })] }, permit(), NOW);
    const summaries = (root: string) =>
      listApprovalLog(root, {}, NOW).records.map((row) => row.summary);
    expect(summaries(one)).toEqual(["one"]);
    expect(summaries(two)).toEqual(["two"]);
    expect(readdirSync(one)).toEqual([]);
    expect(readdirSync(two)).toEqual([]);
  });

  test("a root reached through a linked directory has the one log, kept beside the real root", () => {
    const root = sessionsRoot();
    const alias = mkdtempSync(join(tmpdir(), "approval-log-alias-"));
    roots.push(alias);
    symlinkSync(dirname(root), join(alias, "parent"));
    appendApprovalLog(join(alias, "parent", "sessions"), { records: [entry()] }, permit(), NOW);
    expect(listApprovalLog(root, {}, NOW).records).toHaveLength(1);
    expect(readdirSync(alias)).toEqual(["parent"]);
  });

  test("a root named with . or .. has the one log, kept beside it", () => {
    const root = sessionsRoot();
    appendApprovalLog(`${root}/.`, { records: [entry({ summary: "dot" })] }, permit(), NOW);
    appendApprovalLog(
      `${root}/../sessions`,
      { records: [entry({ summary: "up" })] },
      permit(),
      NOW,
    );
    expect(readdirSync(root)).toEqual([]);
    const summaries = listApprovalLog(root, {}, NOW).records.map((row) => row.summary);
    expect(summaries.sort()).toEqual(["dot", "up"]);
  });

  test("never writes through a link, in place of the root or of any directory of the log", () => {
    const linkedRoot = sessionsRoot();
    const realRoot = join(dirname(linkedRoot), "real-sessions");
    mkdirSync(realRoot);
    rmSync(linkedRoot, { recursive: true });
    symlinkSync(realRoot, linkedRoot);
    expect(() => appendApprovalLog(linkedRoot, { records: [entry()] }, permit(), NOW)).toThrow();
    expect(existsSync(join(dirname(linkedRoot), ".codeshell-state"))).toBe(false);
    // Each of the log's directories in turn: the container's parent, the container, its own.
    for (const depth of [1, 2, 3]) {
      const root = sessionsRoot();
      const parts = [".codeshell-state", basename(stateContainer(root)), "approval-log"];
      let at = realpathSync(dirname(root));
      for (const part of parts.slice(0, depth - 1)) mkdirSync((at = join(at, part)));
      const elsewhere = mkdtempSync(join(tmpdir(), "approval-log-elsewhere-"));
      roots.push(elsewhere);
      symlinkSync(elsewhere, join(at, parts[depth - 1]!));
      expect(() => appendApprovalLog(root, { records: [entry()] }, permit(), NOW)).toThrow();
      expect(readdirSync(elsewhere)).toEqual([]);
    }
  });

  test("a writer holding the sessions root's lock never holds up the log", () => {
    const root = sessionsRoot();
    // As another file written beside the sessions would: it locks their directory.
    const release = acquireFileLock(join(root, "other-v1.json"));
    try {
      const started = Date.now();
      appendApprovalLog(root, { records: [entry()] }, permit(), NOW);
      expect(listApprovalLog(root, {}, NOW).records).toHaveLength(1);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      release();
    }
  });

  test("nor does core opening its state database, which locks the container", () => {
    const root = sessionsRoot();
    const container = stateContainer(root);
    mkdirSync(container, { recursive: true, mode: 0o700 });
    const release = acquireLockOnPath(container);
    try {
      const started = Date.now();
      appendApprovalLog(root, { records: [entry()] }, permit(), NOW);
      expect(listApprovalLog(root, {}, NOW).records).toHaveLength(1);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      release();
    }
  });

  test("a time later than now is kept as now, on writes and imports", () => {
    const root = sessionsRoot();
    appendApprovalLog(
      root,
      { records: [entry({ at: NOW + 10 * 365 * DAY, summary: "future" })] },
      permit(),
      NOW,
    );
    importLegacyApprovals(root, { entries: [legacy("approve", NOW + DAY)] }, permit(), NOW);
    expect(listApprovalLog(root, {}, NOW).records.map((row) => row.at)).toEqual([NOW, NOW]);
    // So it ages out like any other decision instead of topping every page.
    expect(listApprovalLog(root, {}, NOW + APPROVAL_LOG_RETENTION_MS + 1).records).toEqual([]);
    // The import's key still names the entry as the window kept it: a repeat is a no-op.
    expect(
      importLegacyApprovals(root, { entries: [legacy("approve", NOW + DAY)] }, permit(), NOW),
    ).toMatchObject({ imported: 0, duplicates: 1 });
  });

  test("a revoked business call writes nothing", () => {
    const root = sessionsRoot();
    const revoked = permit();
    Atomics.store(revoked, 0, -1);
    expect(() => appendApprovalLog(root, { records: [entry()] }, revoked, NOW)).toThrow(
      "Document write was revoked",
    );
    expect(existsSync(file(root))).toBe(false);
  });

  describe("append validates every field", () => {
    const invalid: [string, unknown][] = [
      ["no records", { records: [] }],
      ["not a list", { records: entry() }],
      ["an unknown input field", { records: [entry()], force: true }],
      ["more than 100 records", { records: Array.from({ length: 101 }, () => entry()) }],
      ["an unknown field", { records: [{ ...entry(), id: "chosen" }] }],
      ["a legacy flag", { records: [{ ...entry(), legacy: true }] }],
      ["a fractional time", { records: [entry({ at: NOW + 0.5 })] }],
      ["a missing time", { records: [{ ...entry(), at: undefined }] }],
      ["an unknown result", { records: [entry({ result: "ignored" as never })] }],
      ["an unknown place", { records: [entry({ via: { kind: "web" } as never })] }],
      [
        "an extra place field",
        { records: [entry({ via: { kind: "desktop", device: "x" } as never })] },
      ],
      [
        "a long device name",
        { records: [entry({ via: { kind: "phone", device: "x".repeat(101) } })] },
      ],
      ["a numeric channel", { records: [entry({ via: { kind: "im", channel: 3 as never } })] }],
      ["an unknown runtime", { records: [entry({ runtime: "gemini" as never })] }],
      ["a long summary", { records: [entry({ summary: "x".repeat(501) })] }],
      ["a long reason", { records: [entry({ reason: "x".repeat(501) })] }],
      ["a long answer", { records: [entry({ answer: "x".repeat(501) })] }],
      ["a long tool name", { records: [entry({ toolName: "x".repeat(201) })] }],
      ["a missing tool name", { records: [{ ...entry(), toolName: undefined }] }],
      ["an empty session id", { records: [entry({ sessionId: "" })] }],
      ["an empty request id", { records: [entry({ requestId: "" })] }],
      ["a numeric request id", { records: [entry({ requestId: 7 as never })] }],
      ["a long request id", { records: [entry({ requestId: "r".repeat(257) })] }],
      ["a once scope", { records: [entry({ scope: "once" as never })] }],
      ["an unknown path scope", { records: [entry({ pathScope: "repo" as never })] }],
    ];
    for (const [name, input] of invalid)
      test(`rejects ${name}`, () => {
        const root = sessionsRoot();
        expect(() => appendApprovalLog(root, input, permit(), NOW)).toThrow();
        expect(existsSync(file(root))).toBe(false);
      });

    test("accepts the empty details of a request it never saw", () => {
      const root = sessionsRoot();
      appendApprovalLog(root, { records: [entry({ toolName: "", summary: "" })] }, permit(), NOW);
      expect(listApprovalLog(root, {}, NOW).records).toHaveLength(1);
    });
  });

  test("list rejects queries it does not understand", () => {
    const root = sessionsRoot();
    for (const query of [
      { limit: 0 },
      { limit: 501 },
      { limit: 1.5 },
      { before: { at: NOW } },
      { before: { at: NOW, id: "x", extra: 1 } },
      { via: "web" },
      { result: "ignored" },
      { sort: "oldest" },
      null,
    ])
      expect(() => listApprovalLog(root, query, NOW)).toThrow();
  });
});

function legacy(decision: "approve" | "deny", at: number, patch: Record<string, unknown> = {}) {
  return {
    decision,
    at,
    ...(decision === "deny" ? { reason: "too risky" } : {}),
    envelope: {
      sessionId: "session-legacy",
      requestId: `request-${at}`,
      request: {
        toolName: "Bash",
        args: { command: `echo ${at}` },
        description: "Run a command",
        riskLevel: "high",
      },
    },
    ...patch,
  };
}

describe("legacy import", () => {
  test("imports the window's former history once, under stable keys", () => {
    const root = sessionsRoot();
    const question = legacy("approve", NOW - 3, {
      envelope: {
        sessionId: "session-legacy",
        requestId: "question",
        request: { toolName: "__ask_user__", args: { question: "Ship?" }, description: "Ship?" },
      },
    });
    const entries = [
      legacy("deny", NOW - 1),
      legacy("approve", NOW - 2),
      question,
      legacy("approve", NOW - APPROVAL_LOG_RETENTION_MS - 1),
      { decision: "maybe", at: NOW },
      legacy("approve", NOW - 4, { envelope: { requestId: "x", request: { toolName: "" } } }),
      "junk",
    ];
    expect(importLegacyApprovals(root, { entries }, permit(), NOW)).toEqual({
      imported: 3,
      duplicates: 0,
      expired: 1,
      invalid: 3,
    });
    expect(listApprovalLog(root, {}, NOW).records).toEqual([
      {
        id: `legacy:session-legacy:request-${NOW - 1}:${NOW - 1}`,
        legacy: true,
        at: NOW - 1,
        result: "denied",
        via: { kind: "desktop" },
        sessionId: "session-legacy",
        requestId: `request-${NOW - 1}`,
        toolName: "Bash",
        summary: `echo ${NOW - 1}`,
        reason: "too risky",
      },
      {
        id: `legacy:session-legacy:request-${NOW - 2}:${NOW - 2}`,
        legacy: true,
        at: NOW - 2,
        result: "approved",
        via: { kind: "desktop" },
        sessionId: "session-legacy",
        requestId: `request-${NOW - 2}`,
        toolName: "Bash",
        summary: `echo ${NOW - 2}`,
      },
      {
        id: `legacy:session-legacy:question:${NOW - 3}`,
        legacy: true,
        at: NOW - 3,
        result: "answered",
        via: { kind: "desktop" },
        sessionId: "session-legacy",
        requestId: "question",
        toolName: "__ask_user__",
        summary: "Ship?",
      },
    ]);
    const before = readFileSync(file(root), "utf8");
    expect(importLegacyApprovals(root, { entries }, permit(), NOW)).toEqual({
      imported: 0,
      duplicates: 3,
      expired: 1,
      invalid: 3,
    });
    expect(readFileSync(file(root), "utf8")).toBe(before);
    // A repeated entry inside one batch is imported once.
    const again = sessionsRoot();
    expect(
      importLegacyApprovals(
        again,
        { entries: [legacy("approve", NOW - 9), legacy("approve", NOW - 9)] },
        permit(),
        NOW,
      ),
    ).toMatchObject({ imported: 1, duplicates: 1 });
  });

  test("a decision already in the log under its session and request is not imported again", () => {
    const root = sessionsRoot();
    // The Host logged a window decision that the window's history also kept.
    const command = (text: string) => ({ toolName: "Bash", args: { command: text } });
    appendApprovalLog(
      root,
      { records: [entry({ at: NOW - 5, sessionId: "s1", requestId: "req-1", summary: "deploy" })] },
      permit(),
      NOW,
    );
    const history = [
      legacy("approve", NOW - 3, {
        envelope: { sessionId: "s1", requestId: "req-1", request: command("deploy") },
      }),
      // The same request id in another session is another decision.
      legacy("approve", NOW - 2, {
        envelope: { sessionId: "s2", requestId: "req-1", request: command("npm test") },
      }),
      // A request the history kept twice is one decision.
      legacy("deny", NOW - 1, {
        envelope: { sessionId: "s2", requestId: "req-1", request: command("npm test") },
      }),
    ];
    expect(importLegacyApprovals(root, { entries: history }, permit(), NOW)).toEqual({
      imported: 1,
      duplicates: 2,
      expired: 0,
      invalid: 0,
    });
    expect(
      listApprovalLog(root, {}, NOW).records.map((row) => [row.sessionId, row.requestId, row.at]),
    ).toEqual([
      ["s2", "req-1", NOW - 2],
      ["s1", "req-1", NOW - 5],
    ]);
  });

  test("secrets in an imported command or reason are masked", () => {
    const root = sessionsRoot();
    const secret = legacy("deny", NOW - 1, {
      reason: "it would print password=hunter2hunter2",
      envelope: {
        sessionId: "session-legacy",
        requestId: "secret",
        request: { toolName: "Bash", args: { command: "psql postgres://app:hunter2@db/prod" } },
      },
    });
    importLegacyApprovals(root, { entries: [secret] }, permit(), NOW);
    expect(listApprovalLog(root, {}, NOW).records).toMatchObject([
      {
        summary: "psql postgres://app:[REDACTED]@db/prod",
        reason: "it would print password=[REDACTED]",
      },
    ]);
  });

  test("a model question the window declined is imported as skipped", () => {
    const root = sessionsRoot();
    const skipped = legacy("deny", NOW - 1, {
      envelope: {
        sessionId: "session-legacy",
        requestId: "question",
        request: { toolName: "__ask_user__", args: { question: "Ship?" }, description: "Ship?" },
      },
    });
    importLegacyApprovals(root, { entries: [skipped] }, permit(), NOW);
    expect(listApprovalLog(root, {}, NOW).records).toMatchObject([
      { result: "skipped", toolName: "__ask_user__", summary: "Ship?" },
    ]);
  });

  test("a legacy entry without a session keeps an empty session part in its key", () => {
    const root = sessionsRoot();
    importLegacyApprovals(
      root,
      {
        entries: [
          legacy("approve", NOW - 1, {
            envelope: { requestId: "r", request: { toolName: "Read", args: { file_path: "/a" } } },
          }),
        ],
      },
      permit(),
      NOW,
    );
    expect(listApprovalLog(root, {}, NOW).records).toEqual([
      {
        id: `legacy::r:${NOW - 1}`,
        legacy: true,
        at: NOW - 1,
        result: "approved",
        via: { kind: "desktop" },
        requestId: "r",
        toolName: "Read",
        summary: "/a",
      },
    ]);
  });

  test("rejects an import request it does not understand", () => {
    const root = sessionsRoot();
    for (const input of [
      {},
      { entries: "x" },
      { entries: [], extra: 1 },
      { entries: Array(1001).fill(1) },
    ])
      expect(() => importLegacyApprovals(root, input, permit(), NOW)).toThrow();
    expect(existsSync(file(root))).toBe(false);
  });
});

describe("approval log routing", () => {
  test("the storage thread dispatches each command and refuses unknown ones", () => {
    const root = sessionsRoot();
    const appended = runApprovalLog(root, "approvalLog/append", {
      input: { records: [entry()] },
      permit: permit(),
    }) as { ids: string[] };
    expect(appended.ids).toHaveLength(1);
    expect(
      (runApprovalLog(root, "approvalLog/list", { input: {} }) as { records: unknown[] }).records,
    ).toHaveLength(1);
    expect(
      runApprovalLog(root, "approvalLog/importLegacy", {
        input: { entries: [] },
        permit: permit(),
      }),
    ).toEqual({ imported: 0, duplicates: 0, expired: 0, invalid: 0 });
    expect(() => runApprovalLog(root, "approvalLog/drop" as never, { input: {} })).toThrow();
  });

  test("business calls carry the caller's permit and fail when storage has stopped", async () => {
    const seen: unknown[] = [];
    const grant = {
      requestId: "call-1",
      permit: permit(),
      signal: new AbortController().signal,
      assertCurrent() {},
    };
    const live = approvalLogOperations(
      Promise.resolve({
        request: async <T>(command: string, payload?: unknown) => {
          seen.push([command, payload]);
          return { ids: ["a"] } as T;
        },
      }),
    );
    expect(await live["approvalLog/append"]({ records: [entry()] }, grant)).toEqual({
      ids: ["a"],
    });
    expect(seen).toEqual([
      ["approvalLog/append", { input: { records: [entry()] }, permit: grant.permit }],
    ]);
    const stopped = approvalLogOperations(
      Promise.resolve({ request: async <T>() => null as T | null }),
    );
    await expect(stopped["approvalLog/list"]({}, grant)).rejects.toThrow(
      "Approval log storage unavailable",
    );
  });
});

describe("kernel decisions", () => {
  const grant = {
    requestId: "call-2",
    permit: permit(),
    signal: new AbortController().signal,
    assertCurrent() {},
  };
  const phone = {
    sessionId: "s1",
    requestId: "r1",
    decision: { approved: true },
    via: { kind: "phone" as const, device: "iPhone" },
    at: NOW,
  };
  function storage(reply: unknown = { ids: ["x"] }) {
    const calls: unknown[] = [];
    return {
      calls,
      owner: Promise.resolve({
        request: async <T>(command: string, payload?: unknown) => {
          calls.push([command, payload]);
          return reply as T;
        },
      }),
    };
  }

  test("Main names a phone's decision and the Host adds what it saw of the request", async () => {
    const { calls, owner } = storage();
    const seen: unknown[] = [];
    const log = kernelDecisionLog(owner, (decision) => {
      seen.push(decision);
      return entry({ via: decision.via, sessionId: decision.sessionId });
    });
    expect(await log["approvalLog/recordDecision"](phone, grant)).toEqual({ recorded: true });
    expect(seen).toEqual([phone]);
    expect(calls).toEqual([
      [
        "approvalLog/append",
        {
          input: { records: [entry({ via: phone.via, sessionId: "s1" })] },
          permit: grant.permit,
        },
      ],
    ]);
  });

  test("a request that was nobody's decision is not recorded", async () => {
    const { calls, owner } = storage();
    const log = kernelDecisionLog(owner, () => undefined);
    expect(await log["approvalLog/recordDecision"](phone, grant)).toEqual({ recorded: false });
    expect(calls).toEqual([]);
  });

  test("a caller whose grant has lapsed records nothing", async () => {
    const { calls, owner } = storage();
    const log = kernelDecisionLog(owner, () => entry());
    const lapsed = {
      ...grant,
      assertCurrent() {
        throw new Error("Business call was superseded");
      },
    };
    await expect(log["approvalLog/recordDecision"](phone, lapsed)).rejects.toThrow("superseded");
    expect(calls).toEqual([]);
  });

  test("rejects a decision it cannot read", async () => {
    const { calls, owner } = storage();
    const log = kernelDecisionLog(owner, () => entry());
    for (const input of [
      { ...phone, extra: 1 },
      { ...phone, sessionId: "" },
      { ...phone, requestId: 7 },
      { ...phone, via: { kind: "pager" } },
      { ...phone, at: -1 },
      { ...phone, decision: [true] },
    ])
      await expect(log["approvalLog/recordDecision"](input as never, grant)).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  test("records a window's accepted decision without waiting, reporting failures", async () => {
    const failures: unknown[] = [];
    const { calls, owner } = storage();
    const seen: unknown[] = [];
    const log = kernelDecisionLog(owner, (decision) => {
      seen.push(decision);
      return entry();
    });
    log.recordWindowDecision(
      { sessionId: "s1", requestId: "r1", decision: { approved: false, reason: "no" } },
      (error) => failures.push(error),
    );
    expect(calls).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen).toEqual([
      {
        sessionId: "s1",
        requestId: "r1",
        decision: { approved: false, reason: "no" },
        via: { kind: "desktop" },
        at: expect.any(Number),
      },
    ]);
    expect(calls).toHaveLength(1);
    expect(failures).toEqual([]);
    const stopped = kernelDecisionLog(storage(null).owner, () => entry());
    stopped.recordWindowDecision({ sessionId: "s1", requestId: "r1", decision: {} }, (error) =>
      failures.push(String(error)),
    );
    log.recordWindowDecision({ sessionId: "s1" }, (error) => failures.push(String(error)));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(failures).toEqual([
      "Error: Invalid approval decision",
      "Error: Approval log storage unavailable",
    ]);
  });
});
