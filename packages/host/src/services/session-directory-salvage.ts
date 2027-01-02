import { closeSync, copyFileSync, fstatSync, openSync, readSync, writeSync } from "node:fs";
import type {
  sqliteDriver,
  SqlValue,
  StorageDatabase,
} from "@cjhyy/code-shell-core/internal/storage";
import { readDirectoryActivity } from "./session-directory-activity.js";
import { directoryRowEntry, directorySource, directoryState } from "./session-directory-state.js";
import {
  salvageSettings,
  storedSessionMeta,
  storedSessionSettings,
  storedSessionSource,
} from "./session-directory-writes.js";

type Registration = {
  sessionId: string;
  projectId: string;
  createdAt: number;
  incarnation: string;
};
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** These begin anew in every ledger. */
const OWN = [
  "directory_meta",
  "directory_clock",
  "project_versions",
  "directory_restore",
  "directory_restore_sessions",
];

/**
 * Copies every row a damaged ledger still gives up into the new one, and names
 * the tables that may miss some. Nothing is inferred: a copied registration
 * counts only once the Session's own files match it, like any other.
 */
export function salvageLedger(
  open: NonNullable<ReturnType<typeof sqliteDriver>>,
  damaged: string,
  copy: string,
  to: StorageDatabase,
  recoverPermission: (id: string) => string,
): { hostId?: string; lost: string[] } {
  const from = openReadable(open, damaged, copy);
  try {
    let hostId: string | undefined;
    try {
      hostId = from.get<{ hostId: string }>("SELECT hostId FROM directory_meta")?.hostId;
    } catch {
      // Unreadable: the new ledger keeps the id it was created with.
    }
    const lost = to
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .map(({ name }) => name)
      .filter((name) => !OWN.includes(name) && !copyRows(from, to, name, recoverPermission));
    // Only its first input can publish a draft. Without that receipt it would
    // stay a draft for good, and keep its Session out of the directory.
    const drafts = ["mobile_session_drafts", "draft_creations", "desktop_draft_proofs"];
    if (["session_inputs", ...drafts].some((name) => lost.includes(name)))
      for (const name of drafts) to.run(`DELETE FROM ${name}`);
    // A round that misses an order would let a lead send the same work again.
    const teams = ["team_runs", "team_run_members", "work_orders"];
    if (teams.some((name) => lost.includes(name)))
      for (const name of [...teams, "work_order_questions"]) to.run(`DELETE FROM ${name}`);
    dropUnusable(to);
    return { ...(hostId && UUID.test(hostId) && { hostId }), lost };
  } finally {
    from.close();
  }
}

/** A list of tables that is complete itself can still name a table whose page
 * is gone. SQLite then reads none at all, so the list ends before that part. */
function openReadable(
  open: NonNullable<ReturnType<typeof sqliteDriver>>,
  damaged: string,
  copy: string,
): StorageDatabase {
  for (let cut = 0; ; cut++) {
    copyFileSync(damaged, copy);
    const more = repairFirstPage(copy, cut);
    const from = open(copy);
    try {
      from.get("SELECT 1 FROM sqlite_master");
      return from;
    } catch {
      if (!more) return from;
      from.close();
    }
  }
}

const PAGE = 4096;
/** The first page says how the file is laid out and where its tables are,
 * nothing about their rows. SQLite reads no table at all while it is wrong.
 * `cut` more parts are taken off the list; false once only one is left. */
function repairFirstPage(copy: string, cut: number): boolean {
  const fd = openSync(copy, "r+");
  try {
    const page = Buffer.alloc(PAGE);
    if (readSync(fd, page, 0, PAGE, 0) < PAGE) return false;
    let parts = 1;
    // The payload fractions are the same in every database.
    if (page.readUIntBE(21, 3) !== 0x402020) {
      page.fill(0, 0, 100);
      page.set([PAGE >> 8, 0, 1, 1, 0, 0x40, 0x20, 0x20], 16);
      page.writeUInt32BE(4, 44); // schema format
      page.writeUInt32BE(1, 56); // UTF-8
    }
    page.write("SQLite format 3\0", "latin1");
    page.fill(1, 18, 20); // rollback journal
    page.writeUInt32BE(0, 28); // page count: use the real size of a truncated file
    if (page[100] === 5) {
      // The list of tables goes on in several pages. End it before one that is gone.
      const kind = Buffer.alloc(1);
      // A truncated leaf can still start with 13. Keeping it in the schema
      // tree makes even intact tables on earlier leaves unreadable.
      const size = fstatSync(fd).size;
      const listed = (child: number) =>
        child > 1 &&
        child * PAGE <= size &&
        readSync(fd, kind, 0, 1, (child - 1) * PAGE) === 1 &&
        kind[0] === 13;
      const pages: number[] = [];
      for (let cell = 0; cell < page.readUInt16BE(103) && cell < 512; cell++) {
        const at = page.readUInt16BE(112 + 2 * cell);
        pages.push(at > PAGE - 4 ? 0 : page.readUInt32BE(at));
      }
      const all = [...pages, page.readUInt32BE(108)];
      const gone = all.findIndex((child) => !listed(child));
      const whole = gone < 0 ? all.length : gone;
      parts = Math.max(whole - cut, Math.min(whole, 1));
      if (parts > 0 && parts < all.length) {
        page.writeUInt16BE(parts - 1, 103);
        page.writeUInt32BE(pages[parts - 1]!, 108);
      }
    }
    writeSync(fd, page, 0, PAGE, 0);
    return parts > 1;
  } finally {
    closeSync(fd);
  }
}

/** Every row before the first and after the last damaged page of one table.
 * False when rows may be missing: SQLite does not vouch for all of its pages,
 * or some rows do not fit the table. */
function copyRows(
  from: StorageDatabase,
  to: StorageDatabase,
  table: string,
  recoverPermission: (id: string) => string,
): boolean {
  const columns = to.all<{ name: string; type: string }>(`PRAGMA table_info(${table})`);
  const names = columns.map(({ name }) => name).join(",");
  // A damaged page can still decode, into values of another kind.
  const settings = table === "session_settings";
  const typed = columns
    // Salvage optional choices individually below, even if one changed type.
    .filter(({ name }) => !settings || !["permission", "model", "effort"].includes(name))
    .map(({ name, type }) => `typeof(${name}) IN ('${type.toLowerCase()}','null')`)
    .join(" AND ");
  const insert = `INSERT OR IGNORE INTO ${table} VALUES (${columns.map(() => "?").join(",")})`;
  const scan = (order: "ASC" | "DESC") => {
    let past: number | undefined;
    for (let limit = 256; ; ) {
      const rest = past === undefined ? "" : ` AND rowid ${order === "ASC" ? ">" : "<"} ${past}`;
      // The name is one that no table has as a column.
      let rows: ({ salvage_rowid: number } & Record<string, SqlValue>)[];
      try {
        rows = from.all(
          `SELECT rowid AS salvage_rowid,${names} FROM ${table} WHERE ${typed}${rest} ORDER BY rowid ${order} LIMIT ${limit}`,
        );
      } catch {
        if (limit === 1) return false;
        limit /= 4;
        continue;
      }
      let end = past;
      for (const { salvage_rowid, ...row } of rows) {
        if (settings) salvageSettings(row, recoverPermission);
        to.run(insert, Object.values(row));
        end = salvage_rowid;
      }
      if (rows.length < limit) return true;
      // Rows can be out of order on a damaged page. Never read the same ones again.
      if (past !== undefined && (order === "ASC" ? end! <= past : end! >= past)) return false;
      past = end;
    }
  };
  if (!scan("ASC")) {
    scan("DESC");
    return false;
  }
  const count = (db: StorageDatabase) =>
    db.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)!.n;
  try {
    // A damaged page can also lose rows without an error.
    const check = from.get<{ quick_check: string }>(`PRAGMA quick_check(${table})`);
    return check?.quick_check === "ok" && count(from) === count(to);
  } catch {
    return false;
  }
}

type Part = "facts" | "source" | "settings" | "meta" | "activity";
/** What a list entry is made of, and where each part is stored. */
const LISTED: [Part, ...string[]][] = [
  ["facts", "directory_state"],
  ["source", "session_sources"],
  ["settings", "session_settings"],
  ["meta", "session_meta", "session_meta_context"],
  ["activity", "directory_activity"],
];

/** Text that decoded but means nothing would later stop whatever parses it. In
 * a list, one such row stops its whole project. */
function dropUnusable(db: StorageDatabase) {
  for (const [table, json] of [
    ["session_turn_queue", "entries"],
    ["directory_writes", "result"],
    ["draft_creations", "settings"],
  ])
    db.run(`DELETE FROM ${table} WHERE NOT json_valid(${json})`);
  // An archive nobody can finish: every other writer of that ledger is gone.
  db.run("DELETE FROM directory_archives WHERE committed=0");
  for (const row of db.all<Registration>("SELECT * FROM registered_sessions")) {
    if (listable(db, row)) continue;
    const remove = (table: string) =>
      db.run(`DELETE FROM ${table} WHERE sessionId=?`, [row.sessionId]);
    if (!listable(db, row, [])) remove("registered_sessions");
    for (const [part, ...tables] of LISTED) if (!listable(db, row, [part])) tables.forEach(remove);
  }
}

/** Whether a list could show this Session with all its stored parts, or with the given ones. */
export function listable(
  db: StorageDatabase,
  row: Registration,
  parts: readonly Part[] = LISTED.map(([part]) => part),
) {
  const { sessionId, incarnation } = row;
  const has = (part: Part) => parts.includes(part);
  try {
    const state = has("facts") ? directoryState(db, row) : undefined;
    const facts = state?.facts ?? {
      provider: "native",
      status: "completed",
      running: false,
      workspaceKind: "main" as const,
    };
    const stored = has("activity") ? readDirectoryActivity(db, sessionId) : undefined;
    directoryRowEntry(
      "host",
      {
        ...row,
        cwd: state?.cwd ?? "/",
        defaults: { user: {} },
        pendingQuestions: 0,
        pendingApprovals: 0,
      },
      {
        facts,
        meta: has("meta") ? storedSessionMeta(db, sessionId) : {},
        settings: has("settings") ? storedSessionSettings(db, sessionId).settings : {},
        source: directorySource(
          has("source") ? storedSessionSource(db, sessionId, incarnation) : { origin: "unknown" },
          facts.provider,
        ),
        activity: {
          activity: stored?.activity ?? null,
          firstMessage: stored?.firstMessage ?? null,
        },
      },
    );
    return true;
  } catch {
    return false;
  }
}
