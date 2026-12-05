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
