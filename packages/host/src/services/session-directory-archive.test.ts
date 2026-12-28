import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import { SessionV2Directory } from "./session-v2-directory.js";

/** Starts to archive the Session and is killed before it can finish. */
const CRASHING_HOST = `
  const { SessionV2Directory } = await import(
    ${JSON.stringify(new URL("./session-v2-directory.ts", import.meta.url).href)}
  );
  const directory = new SessionV2Directory(process.env.DIRECTORY, process.env.SESSIONS);
  directory.beginArchiveRelease("s");
  console.log("started");
  setInterval(() => {}, 1000);`;

test.skipIf(process.platform === "win32")(
  "an archive that a killed Host never finished is dropped although its number is in use again",
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "directory-archive-")));
    const [sessions, cwd, v2] = ["sessions", "workspace", "v2"].map((name) => join(root, name));
    mkdirSync(cwd!);
    const opened: SessionV2Directory[] = [];
    const open = () => {
      const directory = new SessionV2Directory(v2!, sessions!);
      opened.push(directory);
      return directory;
    };
    const rename = (owner: string) => {
      const db = sqliteDriver()!(join(v2!, "directory.sqlite"));
      db.run("UPDATE directory_archives SET token = ? || substr(token, instr(token, '/'))", [
        owner,
      ]);
      db.close();
    };
    // macOS dates processes to the second. The Host must be from an earlier one or a later one.
    await Bun.sleep(Math.max(0, 2_000 - process.uptime() * 1_000));
    let host: ReturnType<typeof spawn> | undefined;
    try {
      const manager = new SessionManager(sessions!);
      const { state } = manager.create(cwd!, "fixture", "codex", "s", null, "desktop");
      const project = { projectId: "a", mainRootId: "a-main" };
      manager.saveStateOrUpdateFields(state, { project });
      const first = open();
      first.register({
        sessionId: "s",
        projectId: "a",
        createdAt: state.startedAt,
        source: { origin: "desktop", runtime: "codex" },
        settings: { permission: "default" },
      });
      first.close();

      host = spawn(process.execPath, ["--eval", CRASHING_HOST], {
        env: { ...process.env, DIRECTORY: v2!, SESSIONS: sessions! },
        stdio: ["ignore", "pipe", "inherit"],
      });
      await once(host.stdout!, "data");
      expect(() => open().archiveState("s")).toThrow("Archive in progress");
      host.kill("SIGKILL");
      await once(host, "exit");

      rename(String(process.pid));
      expect(open().archiveState("s")).toEqual({ registered: true, archivedAt: undefined });
    } finally {
      host?.kill("SIGKILL");
      for (const directory of opened) directory.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);
