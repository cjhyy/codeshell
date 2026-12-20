import { act } from "react";
import { test, expect } from "bun:test";
import { workbenchDirectory as view } from "../workbenchDirectory";
import { directoryRow } from "../test-utils/directory.fixture";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { OPEN_NOTIFICATION_SESSION_EVENT } from "./notificationSessionNavigation";
import { useNotificationSessionNavigation } from "./useNotificationSessionNavigation";
test("newer clicks and teardown supersede late native opens and failed refreshes", async () => {
  ensureMiniDom();
  const old = Object.getOwnPropertyDescriptor(window, "codeshell");
  let open!: (id: string) => void;
  let detached = false;
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: {
      onNotificationOpenSession(fn: typeof open) {
        open = fn;
        return () => {
          detached = true;
        };
      },
    },
  });
  const selected: string[] = [],
    errors: string[] = [];
  view.publish([directoryRow("here")]);
  const pending = Promise.withResolvers<boolean>();
  view.attach(() => pending.promise);
  const hook = await renderHook(() =>
    useNotificationSessionNavigation({
      selectSession: (_, id) => selected.push(id),
      unavailable: (id) => errors.push(id),
    }),
  );
  try {
    await act(async () => {
      open("late");
      window.dispatchEvent(
        Object.assign(new Event(OPEN_NOTIFICATION_SESSION_EVENT), {
          detail: { sessionId: "here" },
        }),
      );
      pending.resolve(true);
      await flushMicrotasks();
    });
    expect(selected).toEqual(["here"]);
    view.attach(async () => {
      throw Error("offline");
    });
    await act(async () => {
      open("gone");
      await flushMicrotasks();
    });
    expect(errors).toEqual(["gone"]);
    open("after");
  } finally {
    await hook.unmount();
    view.attach();
    view.disconnect();
    if (old) Object.defineProperty(window, "codeshell", old);
    else Reflect.deleteProperty(window, "codeshell");
  }
  expect(detached).toBe(true);
  expect(errors).toEqual(["gone"]);
});
