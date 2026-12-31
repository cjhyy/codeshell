import { expect, test } from "bun:test";
import { homeDirectory, filterHome, initialHome } from "../src/session-home";

const projects = [
  { id: "one", path: "/repo", name: "Alpha" },
  { id: "two", path: "/repo/nested", name: "Beta" },
];
function directory(extra: object = {}, current = true) {
  return homeDirectory(
    {
      projects,
      sessions: [
        {
          id: "legacy",
          title: "Mimi work",
          cwd: "/repo/nested/app",
          updatedAt: 60,
          createdAt: 10,
          preview: "Read Me",
        },
        {
          id: "a",
          title: "Deploy",
          projectId: "one",
          cwd: "/repo/nested",
          lastActivityAt: 30,
          activity: { live: true },
        },
        {
          id: "b",
          title: "Fix",
          projectId: "gone",
          cwd: "/repo",
          updatedAt: 20,
          awaitingApproval: true,
        },
        { id: "c", title: "Free", cwd: "/else", updatedAt: 1 },
      ],
      approvals: [],
      ...extra,
    } as Parameters<typeof homeDirectory>[0],
    current,
    "legacy",
  );
}
test("the Host activity clock wins over metadata edits and the last opened marker", () => {
  const { rows } = directory();
  expect(rows.map((r) => r.session.id)).toEqual(["a", "b", "legacy", "c"]);
  expect(rows.filter((r) => r.last).map((r) => r.session.id)).toEqual(["legacy"]);
});
test("pending work counts once, takes precedence over running, and excludes CLI rooms", () => {
  const { rows, unlisted } = directory({
    activeSessionId: "a",
    approvals: [
      { sessionId: "b" },
      { sessionId: "b" },
      { sessionId: "outside" },
      { sessionId: "outside" },
      { sessionId: "c", roomId: "room" },
      {},
    ],
    goalConsent: { sessionId: "legacy" },
  });
  expect(unlisted).toEqual(["outside"]);
  expect(filterHome(rows, { ...initialHome, tab: "running" }, true)).toEqual({
    items: [],
    waiting: 3,
  });
  expect(
    filterHome(rows, { ...initialHome, tab: "waiting" }, true).items.map((r) => r.session.id),
  ).toEqual(["a", "b", "legacy"]);
});
test("project identity is authoritative, legacy paths use the closest root, and search includes previews", () => {
  const { rows } = directory();
  const ids = (project: string | null, query = "") =>
    filterHome(rows, { ...initialHome, project, query }, true).items.map((r) => r.session.id);
  expect(ids("one", "ALPHA")).toEqual(["a"]);
  expect(ids("two", "  read me ")).toEqual(["legacy"]);
  expect(ids("two", "mimi")).toEqual(["legacy"]);
  expect(ids(null)).toEqual(["c"]);
  expect(ids("gone")).toEqual(["b"]);
});
test("unknown activity stays idle unless the selected live chat reports a run", () => {
  const running = (extra: object) =>
    filterHome(directory(extra).rows, { ...initialHome, tab: "running" }, true).items.map(
      (r) => r.session.id,
    );
  expect(running({})).toEqual(["a"]);
  expect(running({ activeSessionId: "c", run: "running" })).toEqual(["a", "c"]);
});
test("an unavailable directory cannot make old approvals or running state actionable", () => {
  const { rows, unlisted } = directory(
    { approvals: [{ sessionId: "outside" }], activeSessionId: "c", run: "running" },
    false,
  );
  expect(unlisted).toEqual([]);
  expect(rows.every((r) => !r.running && !r.waiting)).toBe(true);
  expect(filterHome(rows, { ...initialHome, tab: "waiting" }, false)).toEqual({
    items: rows,
    waiting: 0,
  });
});

test("a CodeShell session is searchable by runtime but does not appear as external history", () => {
  const { rows } = directory({
    sessions: [{ id: "managed", provider: "codex", cwd: "/repo", title: "Report", updatedAt: 1 }],
  });
  expect(filterHome(rows, { ...initialHome, query: "CODEX" }, true).items).toEqual(rows);
  expect(filterHome(rows, { ...initialHome, tab: "external" }, true).items).toEqual([]);
  const claude = directory({
    sessions: [
      { id: "managed", provider: "claude-code", title: "Other", cwd: "/repo", updatedAt: 1 },
    ],
  }).rows;
  expect(filterHome(claude, { ...initialHome, query: "Claude Code" }, true).items).toEqual(claude);
});
