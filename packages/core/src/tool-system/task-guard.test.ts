import { describe, expect, test } from "bun:test";
import type { TaskInfo } from "../types.js";
import { type TodoItem, todoWriteTool } from "./builtin/task.js";
import type { ToolContext } from "./context.js";
import { TaskGuard } from "./task-guard.js";

function inProgress(subject: string, id = "1"): TaskInfo {
  return { id, subject, activeForm: `${subject} in progress`, status: "in_progress" };
}

function createTodoWriteGuard() {
  let tasks: TaskInfo[] = [];
  const context = {
    streamCallback(event) {
      if (event.type === "task_update") tasks = event.tasks;
    },
  } as ToolContext;
  return { context, guard: new TaskGuard(() => tasks) };
}

describe("TaskGuard TodoWrite snapshot freshness", () => {
  test("reminds once after three turns in an unchanged snapshot", () => {
    const tasks = [inProgress("Investigate the issue")];
    const guard = new TaskGuard(() => tasks);

    expect(guard.turnEnded(1)).toBeUndefined();
    expect(guard.turnEnded(2)).toBeUndefined();
    expect(guard.turnEnded(3)).toBeUndefined();
    expect(guard.turnEnded(4)).toContain("in_progress for 3 turns");
    expect(guard.turnEnded(5)).toBeUndefined();
    expect(guard.turnEnded(6)).toBeUndefined();
    expect(guard.turnEnded(7)).toBeUndefined();
  });

  test("does not repeat a reminder even hundreds of turns later", () => {
    const tasks = [inProgress("Wait for the build")];
    const guard = new TaskGuard(() => tasks);

    guard.turnEnded(1);
    expect(guard.turnEnded(4)).toBeDefined();
    expect(guard.turnEnded(1000)).toBeUndefined();
  });

  test("reports each id's actual age and only includes newly stale items", () => {
    const tasks = [inProgress("Build")];
    const guard = new TaskGuard(() => tasks);

    expect(guard.turnEnded(1)).toBeUndefined();
    tasks.push(inProgress("Test", "2"));
    expect(guard.turnEnded(2)).toBeUndefined();
    tasks.push(inProgress("Report", "3"));
    const first = guard.turnEnded(5);
    expect(first).toContain("2 open in_progress todos");
    expect(first).toContain('"Build" (in_progress for 4 turns)');
    expect(first).toContain('"Test" (in_progress for 3 turns)');
    expect(first).not.toContain("Report");

    const next = guard.turnEnded(8);
    expect(next).toContain('"Report" (in_progress for 3 turns)');
    expect(next).not.toContain("Build");
    expect(next).not.toContain("Test");
  });

  test("leaving and re-entering in_progress resets the id within the same snapshot", () => {
    const tasks = [inProgress("Build")];
    const guard = new TaskGuard(() => tasks);

    guard.turnEnded(1);
    expect(guard.turnEnded(4)).toBeDefined();
    tasks[0].status = "pending";
    expect(guard.turnEnded(5)).toBeUndefined();
    tasks[0].status = "in_progress";
    expect(guard.turnEnded(8)).toBeUndefined();
    expect(guard.turnEnded(11)).toContain("in_progress for 3 turns");
  });

  test("a new task at the same position does not inherit the previous task's stale age", () => {
    let tasks = [inProgress("Investigate the issue")];
    const guard = new TaskGuard(() => tasks);

    guard.turnEnded(1);
    expect(guard.turnEnded(4)).toContain("Investigate the issue");
    tasks = [inProgress("Verify the fix")];

    expect(guard.turnEnded(7)).toBeUndefined();
    expect(guard.turnEnded(8)).toBeUndefined();
    expect(guard.turnEnded(9)).toBeUndefined();
    const reminder = guard.turnEnded(10);
    expect(reminder).toContain('"Verify the fix" (in_progress for 3 turns)');
    expect(reminder).not.toContain("Investigate the issue");
  });

  test("a real TodoWrite refresh acknowledges the current plan even when its content is unchanged", async () => {
    const { context, guard } = createTodoWriteGuard();
    const args = {
      todos: [
        {
          content: "Wait for the build",
          activeForm: "Waiting for the build",
          status: "in_progress",
        },
      ],
    };

    await todoWriteTool(args, context);
    guard.turnEnded(1);
    expect(guard.turnEnded(4)).toContain("Wait for the build");

    await todoWriteTool(args, context);
    expect(guard.turnEnded(7)).toBeUndefined();
    expect(guard.turnEnded(9)).toBeUndefined();
    expect(guard.turnEnded(10)).toContain("in_progress for 3 turns");
  });

  test("reminds once per real TodoWrite snapshot across 70 turns with a reused id", async () => {
    const { context, guard } = createTodoWriteGuard();
    const build: TodoItem = { content: "Build", activeForm: "Building", status: "in_progress" };
    const verify: TodoItem = { content: "Verify", activeForm: "Verifying", status: "in_progress" };

    async function reminderTurns(todo: TodoItem, start: number, end: number) {
      await todoWriteTool({ todos: [todo] }, context);
      const turns: number[] = [];
      for (let turn = start; turn <= end; turn++) {
        if (guard.turnEnded(turn) !== undefined) turns.push(turn);
      }
      return turns;
    }

    expect([
      await reminderTurns(build, 1, 20),
      await reminderTurns(build, 21, 28),
      await reminderTurns(verify, 29, 40),
      await reminderTurns({ ...verify, status: "completed" }, 41, 70),
    ]).toEqual([[4], [24], [32], []]);
  });

  test("pending and completed tasks never produce stale reminders", () => {
    const tasks: TaskInfo[] = [
      { ...inProgress("Not started"), status: "pending" },
      { ...inProgress("Already done", "2"), status: "completed" },
    ];
    const guard = new TaskGuard(() => tasks);

    expect(guard.turnEnded(1)).toBeUndefined();
    expect(guard.turnEnded(100)).toBeUndefined();
  });

  test("clearing a snapshot or resetting the guard discards old ages", () => {
    const original = [inProgress("Finish the task")];
    let tasks = original;
    const guard = new TaskGuard(() => tasks);
    guard.turnEnded(1);
    expect(guard.turnEnded(4)).toBeDefined();

    tasks = [];
    expect(guard.turnEnded(5)).toBeUndefined();
    tasks = original;
    expect(guard.turnEnded(7)).toBeUndefined();
    expect(guard.turnEnded(10)).toContain("in_progress for 3 turns");

    guard.reset();
    expect(guard.turnEnded(1)).toBeUndefined();
    expect(guard.turnEnded(4)).toContain("in_progress for 3 turns");
  });
});
