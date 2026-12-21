import { test, expect } from "bun:test";
import { project } from "../../../scripts/session-items-fixture";
import { buildAutomationConversations } from "./sessionOptions";
const row = project([]).open.session;
const projects = [{ id: "p", name: "Project", displayName: "Alpha", path: "/work" }] as never;
const options = {
  unassignedProject: "none",
  noProjectLabel: "No project",
  unknownProjectLabel: "Unknown",
};
test("the Host owns durable identity, updated title and order for ordinary and automated chats", () => {
  const rows = buildAutomationConversations(
    [
      row,
      {
        ...row,
        sessionId: "auto",
        source: { runtime: "native", origin: "automation" },
        title: "New",
        lastActivityAt: 10,
      },
    ],
    projects,
    options,
  );
  expect(rows.map((r) => r.sessionId)).toEqual(["auto", "s"]);
  expect(rows[0]).toMatchObject({
    projectId: "p",
    projectLabel: "Alpha",
    title: "New",
    updatedAt: 10,
    archived: false,
  });
});
test("an archive stays available to resolve a binding but cannot be newly selected", () => {
  expect(
    buildAutomationConversations([{ ...row, archivedAt: 0 }], projects, options)[0]?.archived,
  ).toBe(true);
});
test("drafts, children, rooms and internal sessions never become targets", () => {
  expect(
    buildAutomationConversations(
      [
        { ...row, sessionId: " " },
        { ...row, parentSessionId: "parent" },
        { ...row, source: { runtime: "native", origin: "cli-room" } },
        { ...row, sessionId: "qchat-x" },
        { ...row, sessionId: "panel-task-x" },
      ],
      projects,
      options,
    ),
  ).toEqual([]);
});
test("project identity resolves labels without guessing from cwd or consulting deleted local indices", () => {
  const rows = buildAutomationConversations(
    [
      { ...row, projectId: "none" },
      { ...row, sessionId: "elsewhere", projectId: "missing" },
    ],
    projects,
    options,
  );
  expect(rows.find((r) => r.sessionId === "s")).toMatchObject({
    projectId: null,
    projectLabel: "No project",
  });
  expect(rows.find((r) => r.sessionId === "elsewhere")?.projectLabel).toBe("Unknown");
});
