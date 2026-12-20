import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, sep, resolve } from "node:path";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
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
      const original = JSON.stringify(state);
      assert.equal(state.sessionId, sessionId);
      state.cwd = cwd;
      if (!raw && row.createdAt !== undefined) state.startedAt = row.createdAt;
      state.startedAt ??= row.createdAt ?? Date.now();
      state.kind ??= "work";
      state.stateRevision ??= 0;
      state.origin ??= "desktop";
      state.parentSessionId ??= null;
      if (project) state.project = { projectId, mainRootId };
      if (row.title) state.title = row.title;
      if (original !== JSON.stringify(state))
        await writeFile(path, JSON.stringify(state), { mode: 0o600 });
      if (row.turn) {
        const runId = sessionId + "-turn";
        manager.startSessionRun(state, runId);
        const journal = new SessionOutputJournal(sessions, sessionId, runId);
        journal.append({ type: "session_started", sessionId, runId, promptTokens: 0 });
        journal.append({
          type: "session_user_message",
          sessionId,
          runId,
          clientMessageId: runId,
          text: row.turn.user,
        });
        if (row.turn.tool) {
          const { id, toolName, result } = row.turn.tool;
          journal.append({ type: "tool_use_start", runId, toolCall: { id, toolName, args: {} } });
          journal.append({ type: "tool_result", runId, result: { id, toolName, result } });
        }
        journal.append({ type: "text_delta", runId, text: row.turn.assistant });
        journal.append({
          type: "turn_complete",
          runId,
          reason: "completed",
          text: row.turn.assistant,
        });
        manager.updateSessionState(sessionId, { status: "completed" });
      }
      assert.ok(
        store.register({
          sessionId,
          projectId,
          createdAt: state.startedAt,
          settings: row.settings,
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

// Persist only projects created under the isolated Electron HOME.
export async function seedFixtureProjects(isolated, entries) {
  const desktop = join(isolated.codeShellHome, "desktop");
  await mkdir(desktop, { recursive: true });
  const projects = entries.map(({ name, path }) => {
    assert.ok(resolve(path).startsWith(isolated.home + sep));
    const id = randomUUID(),
      primaryRootId = randomUUID();
    return {
      id,
      name,
      primaryRootId,
      roots: [{ id: primaryRootId, name: "root", path, canonicalIdentity: path, addedAt: 1 }],
      createdAt: 1,
      updatedAt: 1,
      lastOpenedAt: 1,
      revision: 1,
    };
  });
  await writeFile(join(desktop, "projects.json"), JSON.stringify({ version: 2, projects }), {
    mode: 0o600,
    flag: "wx",
  });
  return projects;
}

// An Engine invoked directly by an acceptance test has no Desktop worker to register its result.
export async function registerEngineSession(root, sessionId) {
  const sessions = join(root, "sessions");
  const state = JSON.parse(await readFile(join(sessions, sessionId, "state.json"), "utf8"));
  const store = new SessionV2Directory(join(root, "session-v2"), sessions, join(root, "no-repo"));
  try {
    assert.ok(
      store.register({ sessionId, projectId: state.project.projectId, createdAt: state.startedAt }),
    );
  } finally {
    store.close();
  }
}
