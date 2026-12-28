import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import type { SessionManager, SessionState } from "@cjhyy/code-shell-core";

/** One durable name per canonical path. Keep the live directory observation separate:
 * replacing the workspace may be legitimate between boots, never during a grant. */
function durableName(dataDir: string, canonical: string) {
  const registry = join(dataDir, "hub", "workspaces");
  fs.mkdirSync(registry, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(registry).isDirectory()) throw Error("Invalid Hub workspace registry");
  const file = join(registry, createHash("sha256").update(canonical).digest("hex") + ".json");
  const load = () => {
    const fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 65536) throw Error("Invalid Hub workspace record");
      const record = JSON.parse(fs.readFileSync(fd, "utf8"));
      if (
        record?.path !== canonical ||
        typeof record.id !== "string" ||
        !/^hub-[0-9a-f-]{36}$/.test(record.id)
      )
        throw Error("Invalid Hub workspace identity");
      return record.id as string;
    } finally {
      fs.closeSync(fd);
    }
  };
  try {
    return load();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const tmp = file + "." + randomUUID() + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({ path: canonical, id: "hub-" + randomUUID() }), {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  try {
    fs.linkSync(tmp, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    fs.unlinkSync(tmp);
  }
  return load();
}

export function hubWorkspaceIdentity(
  dataDir: string,
  cwd: string,
  projectId: string,
  sessions: SessionManager,
) {
  const observe = () => {
    const path = fs.realpathSync(cwd);
    const stat = fs.statSync(path, { bigint: true });
    if (!stat.isDirectory()) throw Error("Hub workspace is unavailable");
    return {
      path,
      identity: JSON.stringify([path, String(stat.dev), String(stat.ino)]),
      birth: stat.birthtimeNs,
    };
  };
  const first = observe(),
    rootId = durableName(dataDir, first.path);
  function current() {
    try {
      const now = observe();
      return now.identity === first.identity && now.birth === first.birth;
    } catch {
      return false;
    }
  }

  // Only verified, registered Sessions enter here, once during startup reconciliation.
  // An old name was a digest of path/device/inode. Never adopt a different project,
  // a relocated cwd, a worktree, or another registry's durable name.
  function migrateRoot(state: SessionState) {
    const previous = state.project;
    if (previous?.projectId !== projectId || !/^[a-f0-9]{64}$/.test(previous.mainRootId))
      return false;
    function matches(candidate: SessionState) {
      return (
        candidate.project?.projectId === projectId &&
        candidate.project.mainRootId === previous?.mainRootId &&
        candidate.startedAt === state.startedAt &&
        candidate.stateRevision === state.stateRevision &&
        resolve(candidate.cwd) === resolve(cwd) &&
        fs.realpathSync(candidate.cwd) === first.path &&
        (!candidate.workspace ||
          (candidate.workspace.kind === "main" &&
            fs.realpathSync(candidate.workspace.root) === first.path)) &&
        current()
      );
    }
    try {
      if (!matches(state)) return false;
      sessions.migrateSessionMainRootIfRevision(
        state.sessionId,
        { projectId, mainRootId: rootId },
        cwd,
        state.stateRevision,
        () => {
          const latest = sessions.readSessionState(state.sessionId);
          if (!latest || !matches(latest)) throw Error("Hub workspace changed");
        },
      );
      return true;
    } catch {
      // A conflicting writer or a missing directory leaves the previous grant closed.
      return false;
    }
  }
  return { current, identity: first.identity, rootId, migrateRoot };
}
