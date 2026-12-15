import { expect, test } from "bun:test";
import { ClaudeBackgroundTasks } from "./background-tasks.js";

test("only complete nonempty shell snapshots support early release", () => {
  const state = new ClaudeBackgroundTasks();
  const shell = { task_id: "shell", task_type: "local_bash" };
  const update = (tasks: unknown) => state.observe({ subtype: "background_tasks_changed", tasks });
  expect(state.shellOnly).toBe(false);
  update([shell, { task_id: "ambient", task_type: "local_agent", ambient: true }]);
  expect(state.shellOnly).toBe(true);
  expect(
    state.observe({
      subtype: "task_started",
      task_type: "local_agent",
      task_id: "inner",
      is_backgrounded: true,
    }),
  ).toBe(true);
  expect(state.shellOnly).toBe(false);
  expect(state.display(true)).toMatchObject({
    tasks: [
      { id: "shell", kind: "shell" },
      { id: "inner", kind: "subagent" },
    ],
    waiting: true,
  });
  expect(state.display(true)).toBeUndefined();
  for (const bad of [null, [], [shell, {}], [shell, { task_id: "unknown", task_type: "future" }]]) {
    update(bad);
    expect(state.shellOnly).toBe(false);
  }
  update(Array.from({ length: 80 }, (_, i) => ({ ...shell, task_id: String(i) })));
  const bounded = state.display(true);
  expect(bounded?.tasks).toHaveLength(64);
  expect(bounded?.hasMore).toBe(true);
  expect(state.needsContinuation).toBe(true);
});

test("only a known live background task can answer a provider wait", () => {
  const tasks = new ClaudeBackgroundTasks();
  const agent = { task_id: "child", task_type: "local_agent" };
  const start = { subtype: "task_started", ...agent, is_backgrounded: true };
  tasks.observe({ ...start, ambient: true });
  tasks.observe({ ...start, is_backgrounded: false });
  expect(tasks.hasLiveBackgroundTask).toBe(false);
  tasks.observe(start);
  tasks.observe(start);
  expect(tasks.hasLiveBackgroundTask).toBe(true);
  expect(tasks.display(false)?.tasks).toHaveLength(1);
  tasks.observe({ subtype: "background_tasks_changed", tasks: [agent, agent] });
  expect(tasks.display(true)?.tasks).toHaveLength(1);
  // A replacement list is authoritative even if no individual callback arrived.
  tasks.observe({ subtype: "background_tasks_changed", tasks: [] });
  expect(tasks.hasLiveBackgroundTask).toBe(false);
  for (const list of [[{ ...agent, task_type: "shell" }], [{ ...agent, task_type: "new" }], null]) {
    tasks.observe({ subtype: "background_tasks_changed", tasks: list });
    expect(tasks.hasLiveBackgroundTask).toBe(false);
  }
});

test("a named Claude Bash task can finish in this process without blocking release to queued input", () => {
  const state = new ClaudeBackgroundTasks();
  const task = { task_id: "bg", task_type: "local_bash" };
  state.observe({ subtype: "task_started", ...task, is_backgrounded: false });
  expect(state.hasLiveBackgroundTask).toBe(false);
  state.observe({ subtype: "task_started", ...task, is_backgrounded: true });
  expect(state.hasLiveBackgroundTask).toBe(true);
  expect(state.shellOnly).toBe(false);
  state.observe({ subtype: "background_tasks_changed", tasks: [task] });
  expect(state.hasLiveBackgroundTask).toBe(true);
  expect(state.needsContinuation).toBe(false);
  expect(state.shellOnly).toBe(true);
  state.observe({ subtype: "task_notification", task_id: "bg", status: "completed" });
  expect(state.hasLiveBackgroundTask).toBe(false);
});

test("a resumed subagent survives a late completion for its earlier run", () => {
  const state = new ClaudeBackgroundTasks();
  const task = { task_id: "a", task_type: "local_agent" };
  const start = { subtype: "task_started", ...task, is_backgrounded: true };
  const done = { subtype: "task_notification", task_id: "a", status: "completed" };
  state.observe({ ...start, run_id: "01" });
  state.observe({ ...start, run_id: "02" });
  state.observe({ ...done, run_id: "01" });
  expect(state.display(true)?.tasks).toEqual([{ id: "a", kind: "subagent" }]);
  state.observe({
    subtype: "task_updated",
    task_id: "a",
    run_id: "02",
    patch: { status: "killed" },
  });
  expect(state.display(true)).toMatchObject({ tasks: [], waiting: false });
  expect(state.observe({ ...done, run_id: "02" })).toBe(false);
  state.observe({ subtype: "background_tasks_changed", tasks: [task] });
  state.observe(done);
  expect(state.hasLiveBackgroundTask).toBe(false);
});
