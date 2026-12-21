import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SessionManager } from "@cjhyy/code-shell-core";
import { createHubSessionInput, hubSqliteUnavailable } from "./hub-session-input.js";

const missing = () => undefined;

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "codeshell-hub-sqlite-"));
  const cwd = join(root, "workspace");
  mkdirSync(cwd);
  return {
    root,
    cwd,
    data: join(root, "data"),
    sessions: new SessionManager(join(root, "sessions")),
  };
}

test("a Hub without SQLite fails the same actionable way for a new or an existing ledger", () => {
  const w = workspace();
  try {
    const message = hubSqliteUnavailable(missing);
    expect(message).toContain("requires SQLite");
    expect(message).toContain("Node.js 22.13+");
    expect(message).toContain("20.10+");
    expect(() => createHubSessionInput(w.data, w.cwd, "project", w.sessions, missing)).toThrow(
      message,
    );
    // Refusing never creates the ledger it cannot open.
    expect(existsSync(join(w.data, "session-v2"))).toBe(false);
    mkdirSync(join(w.data, "session-v2"), { recursive: true });
    writeFileSync(join(w.data, "session-v2", "directory.sqlite"), "");
    expect(() => createHubSessionInput(w.data, w.cwd, "project", w.sessions, missing)).toThrow(
      message,
    );
    // With a driver, the same workspace offers ordinary input with receipts.
    expect(hubSqliteUnavailable()).toBeUndefined();
    rmSync(join(w.data, "session-v2"), { recursive: true });
    const hub = createHubSessionInput(w.data, w.cwd, "project", w.sessions);
    try {
      const hello = hub.handle(
        "initialize",
        {
          sessionVersions: [3],
          inputReceipts: true,
          ordinaryInput: true,
        },
        "synthetic",
      ) as { result: { capabilities: Record<string, unknown> } };
      expect(hello.result.capabilities).toMatchObject({ inputReceipts: true, ordinaryInput: true });
    } finally {
      hub.close();
    }
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

/** Runs the built Server under real Node, with or without its SQLite builtin. */
function nodeProbe(disableSqlite: boolean) {
  const node = Bun.which("node");
  if (!node) return undefined;
  const version = spawnSync(node, ["-p", "process.versions.node"], {
    encoding: "utf8",
  }).stdout.trim();
  const [nodeMajor, nodeMinor] = version.split(".").map(Number);
  const sqliteBuiltIn =
    nodeMajor! > 23 ||
    (nodeMajor === 23 && nodeMinor! >= 4) ||
    (nodeMajor === 22 && nodeMinor! >= 13);
  if (!disableSqlite && !sqliteBuiltIn) return undefined;
  const w = workspace();
  const server = pathToFileURL(
    join(import.meta.dir, "..", "..", "dist", "serve", "headless-server.js"),
  ).href;
  const script = `
    const { startHeadlessServer } = await import(${JSON.stringify(server)});
    const report = {};
    for (const authMode of ["hub", "passcode"]) {
      try {
        const started = await startHeadlessServer({
          host: "127.0.0.1", port: 0, cwd: process.argv[1], authMode, passcode: "synthetic-passcode",
          dataDir: process.argv[2] + "-" + authMode,
          workerEntryPath: process.argv[1] + "/missing-worker.js",
        });
        report[authMode] = "started";
        await started.close();
      } catch (error) {
        report[authMode] = String(error?.message ?? error);
      }
    }
    console.log(JSON.stringify(report));
  `;
  const flags = disableSqlite && sqliteBuiltIn ? ["--no-experimental-sqlite"] : [];
  const run = spawnSync(node, [...flags, "--input-type=module", "-e", script, w.cwd, w.data], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: realpathSync(w.root), TMPDIR: realpathSync(w.root) },
    timeout: 60_000,
  });
  try {
    const line = run.stdout.trim().split("\n").at(-1) ?? "";
    return {
      report: JSON.parse(line) as Record<string, string>,
      hubData: existsSync(`${w.data}-hub`),
    };
  } catch {
    throw new Error(`Node probe failed: ${run.status} ${run.stderr}`);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
}

test("real Node without SQLite refuses only the standalone Hub, before creating its data", () => {
  const probe = nodeProbe(true);
  if (!probe) return;
  expect(probe.report.hub).toContain("CodeShell Hub requires SQLite");
  expect(probe.hubData).toBe(false);
  expect(probe.report.passcode).toBe("started");
});

test("real Node with node:sqlite starts the standalone Hub", () => {
  const probe = nodeProbe(false);
  if (!probe) return;
  expect(probe.report).toEqual({ hub: "started", passcode: "started" });
});
