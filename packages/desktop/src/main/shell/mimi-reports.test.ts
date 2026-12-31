import { expect, test } from "bun:test";
import { connectMimiTasks } from "./mimi-reports.js";

test("a cancelled delegation clears its automatic rule without running a closure model", async () => {
  const calls: string[] = [];
  const task = { status: "cancelled" };
  let close!: (task: unknown) => Promise<void>;
  connectMimiTasks({
    longTaskStore: {
      configure: (hooks: any) => {
        close = hooks.onTaskClosed;
      },
    },
    imExternalSubmissions: { isExternal: () => false },
    options: { externalRuntime: {} },
    reports: {
      dispatcher: {
        reportLongTaskClosure: async () => {
          calls.push("model");
          return { superseded: true };
        },
      },
    },
    notices: {
      notifyTaskClosed: async (value: unknown) => {
        expect(value).toBe(task);
        calls.push("cleanup");
      },
    },
  } as never);
  await close(task);
  expect(calls).toEqual(["cleanup"]);
});
