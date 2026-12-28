import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  lstatSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type SessionState } from "@cjhyy/code-shell-core";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { SESSION_HISTORY_FILE } from "@cjhyy/code-shell-host/session-v2";
import { migrationHost, publish } from "./helpers/session-v2/migration-host.js";

const paths: string[] = [];
afterEach(() => {
  for (const dir of paths.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const projectId = "sample-project",
  mainRootId = "sample-mount";
const project = { projectId, mainRootId };
type Creation = { id: string; ready?: true } & Pick<
  NonNullable<SessionState["sessionV2Creation"]>,
  "origin" | "runtime"
>;

function fingerprint(path: string) {
  const hash = createHash("sha256");
  for (const item of readdirSync(path).sort()) {
    const file = join(path, item);
    const s = lstatSync(file);
    hash.update(JSON.stringify([item, s.mode, s.size, s.mtimeMs]));
    if (s.isDirectory()) hash.update(fingerprint(file));
    if (s.isFile()) hash.update(readFileSync(file));
  }
  return hash.digest("hex");
}
function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "session-migration-")));
  paths.push(home);
  const root = join(home, "sessions"),
    store = join(home, "session-v2");
  const cwd = join(home, "sample-workspace"),
    noRepo = join(home, "no-repo");
  const desktop = join(home, "desktop");
  for (const dir of [cwd, noRepo, desktop]) mkdirSync(dir);
  const manager = new SessionManager(root);
  const file = (id: string, name = "state.json") => join(root, id, name);
  function create(
    id: string,
    provider = "sample-provider",
    origin = "desktop",
    dir = cwd,
    withLog = true,
    creation?: { capture?: boolean; proof?: Creation },
  ) {
    const { state } = manager.create(
      dir,
      "sample-model",
      provider,
      id,
      null,
      origin,
      "work",
      false,
      undefined,
      { ...(dir === cwd && { project }), ...creation },
    );
    if (withLog) {
      manager.startSessionRun(state, "first");
      publish(root, id, "first", "first-input", "synthetic question");
    }
  }
  function patch(id: string, values: Record<string, unknown>) {
    writeFileSync(
      file(id),
      JSON.stringify({ ...JSON.parse(readFileSync(file(id), "utf8")), ...values }),
    );
  }
  function run(...args: string[]) {
    const result = spawnSync(
      process.execPath,
      ["--no-env-file", "--no-install", "scripts/migrate-sessions-to-v2.ts", ...args],
      {
        encoding: "utf8",
        env: { ...process.env, HOME: home, CODE_SHELL_HOME: home },
      },
    );
    if (result.status !== 0) throw Error(result.stderr + result.stdout);
    const lines = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const { counts, mode } = lines.pop();
    return {
      counts,
      mode,
      rows: lines,
      byId: Object.fromEntries(lines.map((row) => [row.sessionId, row])),
    };
  }
  const db = (name = "directory.sqlite") => sqliteDriver()!(join(store, name));
  return { home, cwd, noRepo, root, store, desktop, file, create, patch, run, db };
}

test("manual preview selects main roots and dates, transfers UI buckets and opens every source via Host", async () => {
  const f = fixture();
  f.create("native");
  f.create("external", "codex");
  f.create("loose", "sample-provider", "desktop", f.noRepo);
  f.create("scheduled", "claude-code", "automation");
  f.create("mobile-name", "acp");
  f.patch("mobile-name", { origin: undefined });
  writeFileSync(
    join(f.desktop, "session-catalog.json"),
    JSON.stringify({
      version: 1,
      revision: 2,
      indices: {
        [projectId]: {
          sessions: [
            { id: "ui-native", engineSessionId: "native", title: "Chosen title", pinned: true },
            { id: "external", title: "Runtime" },
            { id: "scheduled", title: "Task", archived: true, source: "automation" },
            { id: "mobile-name", pendingFirstRun: true, title: "Draft" },
          ],
        },
      },
    }),
  );
  const settings = join(f.home, "export.json");
  writeFileSync(
    settings,
    JSON.stringify({
      "codeshell.overrides.permission": JSON.stringify({
        [projectId + "::ui-native"]: "accept_edits",
        "__no_repo__::loose": "plan",
      }),
      "codeshell.overrides.model": {
        [projectId + "::ui-native"]: "chosen-model",
        [projectId + "::native"]: "wrong-model",
      },
    }),
  );
  const flags = ["--all", "--local-storage", settings];
  const before = fingerprint(f.home);
  const dry = f.run(...flags);
  expect(dry.mode).toBe("dry-run");
  expect(dry.counts.migrate).toBe(5);
  for (const row of dry.rows) {
    expect(row.projectId).toBe(row.sessionId === "loose" ? unassignedSessionProject : projectId);
    expect(row.bytes).toBeGreaterThan(0);
    expect(row.action).toBe("migrate");
  }
  expect(f.run("--project", f.cwd, "--dry-run").rows).toHaveLength(4);
  expect(f.run("--since", "2999-01-01").rows).toEqual([]);
  expect(
    f.run("--session", "native", "--session", "loose", "--session", "native").rows,
  ).toHaveLength(2);
  expect(fingerprint(f.home)).toBe(before);
  expect(existsSync(f.store)).toBe(false);
  const old = fingerprint(f.root);
  expect(f.run(...flags, "--apply").rows.map((row) => row.action)).toEqual(
    dry.rows.map((row) => row.action),
  );
  expect(fingerprint(f.root)).toBe(old);
  const versions = f.db();
  expect(
    versions.get<{ version: number }>("SELECT version FROM project_versions WHERE projectId=?", [
      projectId,
    ]),
  ).toEqual({ version: 4 });
  expect(versions.all("SELECT * FROM directory_writes")).toEqual([]);
  versions.close();
  const host = migrationHost(f.home, projectId, mainRootId, f.cwd);
  const loose = migrationHost(f.home, unassignedSessionProject, unassignedSessionProject, f.noRepo);
  try {
    for (const [id, runtime, origin] of [
      ["native", "native", "desktop"],
      ["external", "codex", "desktop"],
      ["loose", "native", "desktop"],
      ["scheduled", "claude-code", "automation"],
      ["mobile-name", "acp", "unknown"],
    ] as const) {
      const result = await (id === "loose" ? loose : host).open(id);
      expect(result.session.source).toEqual({ origin, runtime });
      expect(result.turns[0].items?.map((item) => item.type)).toEqual([
        "userMessage",
        "agentMessage",
      ]);
      if (id === "native")
        expect(result.session).toMatchObject({
          title: "Chosen title",
          titleSource: "custom",
          pinnedAt: expect.any(Number),
          settings: { permission: "acceptEdits", model: "chosen-model" },
        });
      if (id === "loose") expect(result.session.settings.permission).toBe("plan");
      if (id === "scheduled") expect(result.session.archivedAt).toBeNumber();
      if (id === "mobile-name") expect(result.session.title).toBe("synthetic question");
    }
    expect(() => host.send("scheduled")).toThrow("Input refused");
  } finally {
    loose.close();
    host.close();
  }
});

test("a Session with a creation proof is registered again as what it was, and a wrong proof stops only its own", async () => {
  const f = fixture();
  const created = (
    id: string,
    { origin, runtime }: Omit<Creation, "id">,
    { ready = true, dir = f.cwd } = {},
  ) => {
    const native = runtime === "native";
    f.create(id, native ? "sample-provider" : runtime, origin, dir, true, {
      capture: native,
      proof: { id: "proof-" + id, origin, runtime, ...(!native && ready && { ready }) },
    });
  };
  created("native", { origin: "desktop", runtime: "native" });
  created("loose", { origin: "desktop", runtime: "native" }, { dir: f.noRepo });
  created("scheduled", { origin: "automation", runtime: "claude-code" });
  created("room", { origin: "cli-room", runtime: "codex" }, { ready: false });
  created("pet-work-1", { origin: "desktop", runtime: "codex" });
  // Phones and the Hub record the date only.
  f.create("phone", "sample-provider", "desktop", f.cwd, true, { capture: true });
  // The last run was held to a stricter permission than the defaults.
  f.patch("native", { runPermissionProfile: { runId: "first", permissionMode: "plan" } });

  created("copied", { origin: "desktop", runtime: "native" });
  cpSync(join(f.root, "copied"), join(f.home, "copy"), { recursive: true });
  rmSync(join(f.root, "copied"), { recursive: true });
  renameSync(join(f.home, "copy"), join(f.root, "copied"));
  created("foreign", { origin: "desktop", runtime: "native" });
  const { sessionV2Creation } = JSON.parse(readFileSync(f.file("foreign"), "utf8"));
  f.patch("foreign", { sessionV2Creation: { ...sessionV2Creation, coverage: "0".repeat(64) } });
  created("partial", { origin: "desktop", runtime: "native" });
  f.patch("partial", { stateRevision: undefined });
  created("unstarted", { origin: "desktop", runtime: "codex" }, { ready: false });
  f.patch("unstarted", { runId: undefined, turnCount: 0 });
  created("tampered", { origin: "desktop", runtime: "native" });
  const journal = f.file("tampered", "output-journal.jsonl");
  const text = readFileSync(journal, "utf8");
  writeFileSync(journal, text.replace("synthetic question", "synthetic tampered"));

  const dry = f.run("--all");
  const applied = f.run("--all", "--apply");
  expect(applied.counts).toEqual({ migrate: 6, rebuild: 0, skipped: 5, failed: 0 });
  expect(dry.counts).toEqual(applied.counts);
  for (const [id, reason] of Object.entries({
    copied: "Session files are not the ones it was created with",
    foreign: "Creation proof does not match the Session files",
    partial: "Incomplete state.json",
    unstarted: "Pending Host creation proof",
    tampered: "damaged",
  }))
    expect(applied.byId[id].reason).toContain(reason);
  const db = f.db();
  expect(db.all("SELECT sessionId, proofId FROM session_creation_receipts ORDER BY 1")).toEqual(
    ["loose", "native", "pet-work-1", "room", "scheduled"].map((sessionId) => ({
      sessionId,
      proofId: "proof-" + sessionId,
    })),
  );
  db.close();
  const host = migrationHost(f.home, projectId, mainRootId, f.cwd);
  try {
    for (const [id, source, settings] of [
      ["native", { origin: "desktop", runtime: "native" }, { permission: "plan" }],
      ["scheduled", { origin: "automation", runtime: "claude-code" }, {}],
      ["room", { origin: "cli-room", runtime: "codex" }, {}],
      ["pet-work-1", { origin: "desktop", runtime: "codex" }, {}],
      ["phone", { origin: "desktop", runtime: "native" }, {}],
    ] as const) {
      const { session, turns } = await host.open(id);
      expect(session).toMatchObject({ source, settings, title: "synthetic question" });
      expect(turns[0].items).toHaveLength(2);
    }
    expect(host.send("native")).toBeString();
  } finally {
    host.close();
  }
});

test("resumed input commits once, replay survives a rerun, rebuild replaces just the selected history", async () => {
  const f = fixture();
  f.create("one");
  f.create("two");
  expect(f.run("--all", "--apply").counts.migrate).toBe(2);
  const host = migrationHost(f.home, projectId, mainRootId, f.cwd);
  let turn;
  try {
    turn = host.send("one");
    expect(turn).toBeString();
    const result = await host.open("one");
    expect(result.turns.map((t) => t.turnId)).toEqual([turn!, "first"]);
  } finally {
    host.close();
  }
  const history = f.db(SESSION_HISTORY_FILE);
  history.run("DELETE FROM items WHERE sessionId='one'");
  history.close();
  const directory = join(f.store, "directory.sqlite");
  const before = readFileSync(directory);
  expect(f.run("--all", "--apply").counts.skipped).toBe(2);
  expect(f.run("--session", "one", "--rebuild", "--apply").counts.rebuild).toBe(1);
  expect(readFileSync(directory).equals(before)).toBe(true);
  const reopened = migrationHost(f.home, projectId, mainRootId, f.cwd);
  try {
    expect(reopened.hostId).toBe(host.hostId);
    expect(reopened.send("one")).toBe(turn);
    expect((await reopened.open("one")).turns[0].items).toHaveLength(2);
    expect((await reopened.open("two")).turns).toHaveLength(1);
  } finally {
    reopened.close();
  }
  const db = f.db();
  expect(db.all("SELECT * FROM registered_sessions")).toHaveLength(2);
  expect(db.all("SELECT * FROM session_inputs")).toHaveLength(1);
  db.close();
});

test("ineligible, damaged or incomplete sessions are isolated and leave no partial registrations or projections", () => {
  const f = fixture();
  f.create("healthy");
  f.create("old", "sample", "desktop", f.cwd, false);
  for (const [id, patch] of Object.entries({
    child: { parentSessionId: "parent" },
    temp: { ephemeral: true },
    wrong: { project: undefined },
    bad: { project: { projectId } },
    missing: { provider: undefined },
    pet: { kind: "pet" },
    barrier: { outputRecoveryIncomplete: true },
    noRevision: { stateRevision: undefined },
  })) {
    f.create(id);
    f.patch(id, patch);
  }
  f.create("unbound", "native", "automation", f.noRepo);
  f.create("broken");
  writeFileSync(f.file("broken"), "{");
  f.create("incomplete");
  rmSync(f.file("incomplete", "transcript.jsonl"));
  f.create("damaged");
  const journal = f.file("damaged", "output-journal.jsonl");
  const text = readFileSync(journal, "utf8");
  expect(text).toContain("synthetic question");
  writeFileSync(journal, text.replace("synthetic question", "synthetic tampered"));
  symlinkSync(join(f.root, "healthy"), join(f.root, "linked"));
  expect(f.run("--session", "linked").byId.linked.reason).toContain("state.json");
  const dry = f.run("--all");
  const applied = f.run("--all", "--apply");
  expect(applied.counts).toEqual(dry.counts);
  expect(applied.counts.migrate).toBe(1);
  expect(applied.counts.failed).toBe(0);
  for (const [id, reason] of Object.entries({
    old: "transcript only",
    child: "Child",
    temp: "Ephemeral",
    wrong: "binding",
    bad: "mainRootId",
    missing: "provider",
    pet: "kind",
    barrier: "recovery",
    noRevision: "stateRevision",
    unbound: "Automation",
    broken: "state.json",
    incomplete: "transcript",
    damaged: "damaged",
  })) {
    expect(dry.byId[id].reason).toContain(reason);
    expect(applied.byId[id].reason).toBe(dry.byId[id].reason);
  }
  for (const [name, tables] of [
    ["directory.sqlite", ["registered_sessions", "directory_activity", "session_sources"]],
    [SESSION_HISTORY_FILE, ["turns", "items", "projection_state"]],
  ] as const) {
    const db = f.db(name);
    for (const table of tables)
      expect(db.all(`SELECT DISTINCT sessionId FROM ${table}`)).toEqual([{ sessionId: "healthy" }]);
    db.close();
  }
});

test("a failed history write rolls back registration, metadata and project version", () => {
  const f = fixture();
  f.create("control");
  f.run("--apply", "--all");
  f.create("candidate");
  const history = f.db(SESSION_HISTORY_FILE);
  history.exec(`CREATE TRIGGER blocked BEFORE INSERT ON items
      WHEN NEW.sessionId='candidate' BEGIN SELECT RAISE(ABORT,'write blocked'); END;`);
  history.close();
  writeFileSync(
    join(f.desktop, "session-catalog.json"),
    JSON.stringify({
      version: 1,
      indices: { [projectId]: { sessions: [{ id: "candidate", title: "Title", pinned: true }] } },
    }),
  );
  const directory = join(f.store, "directory.sqlite");
  const before = readFileSync(directory);
  expect(() => f.run("--apply", "--session", "candidate")).toThrow("write blocked");
  expect(readFileSync(directory).equals(before)).toBe(true);
  const after = f.db(SESSION_HISTORY_FILE);
  expect(after.all("SELECT sessionId FROM turns")).toEqual([{ sessionId: "control" }]);
  after.close();
});

test("explicit apply scope, invalid dates, broken overrides and unregistered rebuilds fail closed", () => {
  const f = fixture();
  f.create("sample");
  expect(() => f.run("--apply")).toThrow("explicit selection");
  expect(() => f.run("--all", "--apply", "--dry-run")).toThrow("either");
  expect(() => f.run("--since", "2026-02-30", "--apply")).toThrow("valid");
  expect(f.run("--all", "--rebuild", "--apply").byId.sample.reason).toBe("Not registered");
  const path = join(f.home, "export.json");
  writeFileSync(
    path,
    JSON.stringify({ "codeshell.overrides.permission": { [projectId + "::sample"]: "invalid" } }),
  );
  expect(f.run("--all", "--local-storage", path).byId.sample.reason).toContain("permission");
  expect(existsSync(f.store)).toBe(false);
});

test("size counts nested files without following links, and a linked database cannot overwrite a source", () => {
  const f = fixture();
  f.create("sample");
  const initial = f.run("--all").byId.sample.bytes;
  const dir = f.file("sample", "files");
  mkdirSync(dir);
  writeFileSync(join(dir, "asset"), "abc");
  symlinkSync(f.root, join(dir, "loop"));
  expect(f.run("--all").byId.sample.bytes).toBe(initial + 3);
  mkdirSync(f.store);
  symlinkSync(f.file("sample"), join(f.store, SESSION_HISTORY_FILE));
  const before = fingerprint(f.home);
  expect(() => f.run("--all", "--apply")).toThrow("Unsafe database file");
  expect(fingerprint(f.home)).toBe(before);
});

test("checks exact mounted project and execution root, and never resumes an interrupted archive", () => {
  const f = fixture();
  f.create("kept");
  f.create("changed");
  f.patch("changed", { project: { projectId, mainRootId: "removed-root" } });
  f.create("branch");
  const other = join(f.home, "checkout");
  mkdirSync(other);
  f.patch("branch", {
    workspace: {
      kind: "worktree",
      root: other,
      worktree: { path: other, baseRef: "main", branch: "topic", createdBy: "codeshell" },
    },
  });
  writeFileSync(
    join(f.desktop, "projects.json"),
    JSON.stringify({
      version: 2,
      projects: [
        { id: projectId, roots: [{ id: mainRootId, path: f.cwd, canonicalIdentity: f.cwd }] },
      ],
    }),
  );
  expect(f.run("--session", "kept", "--apply").counts.migrate).toBe(1);
  const db = f.db();
  db.exec(`INSERT INTO session_meta VALUES('kept',NULL,NULL,1,1);
     INSERT INTO directory_archives SELECT sessionId,incarnation,'pending',1 FROM registered_sessions;`);
  db.close();
  const original = fingerprint(f.root);
  const before = fingerprint(f.store);
  expect(f.run("--project", f.cwd).byId.changed.reason).toContain("mainRootId");
  expect(fingerprint(f.store)).toBe(before);
  const result = f.run("--project", f.cwd, "--apply");
  expect(result.counts).toEqual({ migrate: 1, skipped: 2, failed: 0, rebuild: 0 });
  expect(result.byId.branch.mainRoot).toBe(f.cwd);
  expect(fingerprint(f.root)).toBe(original);
  const after = f.db();
  expect(after.all("SELECT token FROM directory_archives")).toEqual([{ token: "pending" }]);
  after.close();
});

test("rebuild proves the original journal from the start and retains the last good index on failure", () => {
  const f = fixture();
  f.create("published");
  f.run("--all", "--apply");
  const path = join(f.store, SESSION_HISTORY_FILE);
  const before = readFileSync(path);
  const journal = f.file("published", "output-journal.jsonl");
  const text = readFileSync(journal, "utf8");
  writeFileSync(journal, text.replace("synthetic question", "synthetic tampered"));
  expect(f.run("--all", "--apply", "--rebuild").byId.published.reason).toContain("damaged");
  expect(readFileSync(path).equals(before)).toBe(true);
});
