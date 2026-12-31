import { expect, test } from "bun:test";
import type { ToolContext } from "@cjhyy/code-shell-core/extension";
import { taskInboxTool, taskInboxPreview } from "./task-inbox-tool.js";

test("page the authorized snapshot without inventing missing rows or flattening stale status", async () => {
  const tasks = Array.from({ length: 23 }, (_, i) => ({
    taskKey: "key-" + i,
    status: i === 21 ? "waiting" : "done",
    title: "Entry " + i,
    summary: "private detail " + i,
    workspacePath: "/path/" + i,
  }));
  const inbox = { total: 100, truncated: true, staleSources: ["automation"], tasks };
  const ctx = { runScopedServices: { petTaskInbox: () => inbox } } as ToolContext;
  const before = structuredClone(inbox);
  const preview = taskInboxPreview(inbox);
  expect(preview).toMatchObject({
    shown: 8,
    available: 23,
    availableByStatus: { done: 22, waiting: 1 },
    total: 100,
    truncated: true,
    staleSources: ["automation"],
  });
  expect(JSON.stringify(preview)).toContain("key-21");
  expect(JSON.stringify(preview)).not.toContain("private detail");
  const listed: string[] = [];
  let offset: number | undefined = 0;
  do {
    const page = JSON.parse(await taskInboxTool({ offset }, ctx));
    expect(page.tasks.length).toBeLessThanOrEqual(10);
    expect(page.truncated).toBe(true);
    for (const row of page.tasks) listed.push(row.taskKey);
    offset = page.nextOffset;
  } while (offset !== undefined);
  expect(listed).toEqual(tasks.map((row) => row.taskKey));
  expect(JSON.parse(await taskInboxTool({ task_key: "missing" }, ctx)).task).toBeNull();
  expect(JSON.parse(await taskInboxTool({ query: "PRIVATE DETAIL 20" }, ctx)).matches).toBe(1);
  expect(inbox).toEqual(before);
  expect(taskInboxPreview({ ...inbox, truncated: false, tasks: tasks.slice(0, 2) })).toMatchObject({
    truncated: true,
  });
});

test("a missing or invalid snapshot stays unavailable and invalid arguments are rejected", async () => {
  expect(await taskInboxTool({})).toContain("unavailable");
  const duplicate = { tasks: [{ taskKey: "x" }, { taskKey: "x" }] };
  const ctx = { runScopedServices: { petTaskInbox: () => duplicate } } as ToolContext;
  expect(await taskInboxTool({}, ctx)).toContain("unavailable");
  for (const bad of [{ offset: -1 }, { query: " " }, { task_key: "x", offset: 0 }, { file: "x" }])
    expect(await taskInboxTool(bad, ctx)).toContain("Error: supply");
});
