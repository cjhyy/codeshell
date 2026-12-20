import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";

// Only named, synthetic rows supplied by an isolated test. Never scan a profile.
export async function registerFixtureSessions(root, rows, project) {
  const sessions = join(root, "sessions"),
    noRepo = join(root, "no-repo");
  await mkdir(noRepo, { recursive: true });
  const projectId = project?.id ?? unassignedSessionProject;
  const mainRootId = project?.primaryRootId ?? project?.roots[0]?.id;
  const cwd = project ? project.roots.find((row) => row.id === mainRootId).path : noRepo;
  const manager = new SessionManager(sessions);
  const store = new SessionV2Directory(join(root, "session-v2"), sessions, noRepo);
  try {
    for (const row of rows) {
      const sessionId = row.engineSessionId ?? row.id;
      assert.match(sessionId, /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/);
      const path = join(sessions, sessionId, "state.json");
      const raw = await readFile(path, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      const state = raw
        ? JSON.parse(raw)
        : manager.create(cwd, "fixture", "fixture", sessionId, null, "desktop").state;
      state.sessionId = sessionId;
      state.cwd = cwd;
      state.startedAt ??= row.createdAt ?? Date.now();
      state.origin ??= "desktop";
      state.parentSessionId ??= null;
      if (project) state.project = { projectId, mainRootId };
      if (row.title) state.title = row.title;
      await writeFile(path, JSON.stringify(state), { mode: 0o600 });
      assert.ok(
        store.register({
          sessionId,
          projectId,
          createdAt: state.startedAt,
          source: { origin: "desktop", runtime: "native" },
        }),
        sessionId,
      );
      if (row.archived) assert.ok(store.archiveRegistered(sessionId, true));
    }
  } finally {
    store.close();
  }
}
