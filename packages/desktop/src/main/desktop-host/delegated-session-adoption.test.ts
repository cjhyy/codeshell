import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { adoptDelegatedSessions } from "./delegated-session-adoption.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

test("Host start registers the delegated Sessions an earlier build left out, once", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "adopt-")));
  const root = join(home, "sessions");
  const noRepo = join(home, "no-repo");
  const gone = join(home, "unmounted");
  for (const path of [noRepo, gone]) mkdirSync(path);
  const directory = new SessionV2Directory(join(home, "v2"), root, noRepo);
  cleanups.push(() => {
    directory.close();
    rmSync(home, { recursive: true, force: true });
  });
  const sessions = new SessionManager(root);
  const create = (
    id: string,
    options: { cwd?: string; provider?: string; journal?: false } = {},
  ) => {
    sessions.create(
      options.cwd ?? noRepo,
      "model",
      options.provider ?? "openai",
      id,
      null,
      "desktop",
      "work",
    );
    if (options.journal === false) return;
    new SessionOutputJournal(root, id, { kind: "host", id: "owner" }).append({
      type: "session_user_message",
      runId: "turn",
      sessionId: id,
      text: "look",
      clientMessageId: "c",
    });
  };
  create("pet-work-lost");
  create("pet-work-archived");
  const archived = join(root, "pet-work-archived", "state.json");
  writeFileSync(
    archived,
    JSON.stringify({ ...JSON.parse(readFileSync(archived, "utf8")), archivedAt: 5 }),
  );
  create("pet-work-old", { journal: false });
  create("pet-work-external", { provider: "codex" });
  create("pet-work-unmounted", { cwd: gone });
  create("s-window");
  const adopted: string[] = [];
  const run = () =>
    adoptDelegatedSessions({
      root,
      sessions,
      registered: async (id) => !!directory.registeredProject(id),
      project: (cwd) => (cwd === noRepo ? unassignedSessionProject : undefined),
      register: async (input) => directory.register(input),
      adopted: (id) => adopted.push(id),
    });
  await run();
  await run();
  expect(adopted).toEqual(["pet-work-lost"]);
  expect(directory.registeredProject("pet-work-lost")).toBe(unassignedSessionProject);
  expect(directory.registeredProject("pet-work-archived")).toBeFalsy();
  // A committed directory row is what every list shows.
  expect(
    directory.directory.run({ kind: "rows", projects: [unassignedSessionProject] }),
  ).toMatchObject({ rows: [{ candidate: { sessionId: "pet-work-lost" } }] });
});
