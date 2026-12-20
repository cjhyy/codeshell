import { test, expect } from "bun:test";
import { WorkbenchDirectory } from "../workbenchDirectory";
import { directoryRow } from "../test-utils/directory.fixture";
import { resolveNotificationSession } from "./notificationSessionNavigation";
test("only selectable directory sessions can be notified", async () => {
  const view = new WorkbenchDirectory();
  view.publish(
    [
      directoryRow("a", "none"),
      { ...directoryRow("b"), archivedAt: 1 },
      { ...directoryRow("child"), parentSessionId: "a" },
    ],
    "none",
  );
  expect((await resolveNotificationSession("a", view))?.projectId).toBeNull();
  for (const id of [" ", "b", "child", "removed"])
    expect(await resolveNotificationSession(id, view)).toBeNull();
  view.publish([]);
  expect(await resolveNotificationSession("a", view)).toBeNull();
});
test("a missed notification resolves against the refreshed authorized directory", async () => {
  const view = new WorkbenchDirectory();
  view.attach(async () => {
    view.publish([directoryRow("late")]);
    return true;
  });
  expect((await resolveNotificationSession("late", view))?.session.id).toBe("late");
});
