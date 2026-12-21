import { expect, mock, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../../packages/web/src/test-utils/renderHook";
import { appState } from "./react-native-fixture";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import type { WorkbenchApi } from "../src/workbench-api";
import { TASKS_PATH } from "../src/activity-feed";
import { MIMI_CHAT_PATH } from "../src/mimi-chat";

function notification(kind: string, identifier = kind) {
  return {
    notification: {
      date: Date.now(),
      request: { identifier, content: { data: { kind, taskId: "ignore", hostId: "ignore" } } },
    },
  };
}
type Response = ReturnType<typeof notification>;
let listener: ((event: Response) => void) | undefined;
let last: Response | undefined;
mock.module("expo-notifications", () => ({
  getLastNotificationResponse: () => last,
  clearLastNotificationResponse: () => {
    last = undefined;
  },
  addNotificationResponseReceivedListener: (cb: typeof listener) => {
    listener = cb;
    return {
      remove: () => {
        listener = undefined;
      },
    };
  },
}));
mock.module("@expo/vector-icons/Feather", () => ({ default: () => null }));
mock.module("../src/WorkSessionTranscript", () => ({ WorkSessionTranscript: () => null }));
mock.module("../src/ActivityUI", () => ({
  useCopy: () => (zh: string) => zh,
  styles: {},
  ActivityBar: () => null,
  ActivityTabs: () => null,
  stamp: () => "",
}));
const { useNotificationOpen } = await import("../src/MobilePushSettings");
const { useWorkbenchActivity } = await import("../src/WorkbenchActivity");

async function harness() {
  const opened: unknown[] = [];
  const reads: string[] = [];
  let resumes = 0;
  let owner: string | undefined;
  let enabled = true;
  const api = {
    display: {
      get owner() {
        return owner;
      },
    },
    onAccessLost: () => () => {},
    async read(path: string) {
      reads.push(path);
      return path === TASKS_PATH
        ? { schemaVersion: 1, refreshedAt: 100, partial: false, truncated: false, tasks: [] }
        : { petSessionId: "pet", entries: [], hasMore: false };
    },
  } as unknown as WorkbenchApi;
  ensureMiniDom();
  const root = createRoot(document.createElement("div"));
  let panel: ReturnType<typeof useWorkbenchActivity>["panel"];
  function Host() {
    const activity = useWorkbenchActivity({
      app: {
        status: owner ? "online" : "offline",
        mobilePush: owner ? { enabled } : undefined,
      } as RemoteApp,
      api,
      owner,
      deviceName: "Studio",
      visible: false,
      promptAllowed: true,
      onSession: (id) => opened.push(id),
    });
    useNotificationOpen(
      () => resumes++,
      activity.reminder,
      (kind) => opened.push(kind),
    );
    panel = activity.panel;
    return null;
  }
  const render = () =>
    act(async () => {
      root.render(createElement(Host));
    });
  await render();
  return {
    reads,
    opened,
    resumes: () => resumes,
    panel: () => panel,
    dispose: () => act(async () => root.unmount()),
    async set(next?: string, notifications = true) {
      owner = next;
      enabled = notifications;
      await render();
    },
  };
}
test("cold + duplicate + foreground confirm reads only the current computer, never selects a session", async () => {
  appState.emit("background");
  const response = notification("reminder", "cold");
  last = response;
  const phone = await harness();
  try {
    expect(last).toBeUndefined();
    await act(async () => listener?.(response));
    await phone.set("A");
    expect(phone.panel()).toBeUndefined();
    await act(async () => appState.emit("active"));
    expect(phone.panel()?.title).toBe("查看提醒");
    expect(phone.reads).toEqual([]);
    // Press the confirmation in the real sheet content, without mounting a native modal.
    const confirm = phone
      .panel()!
      .overlay!.props.children.find((child: any) => child.props.accessibilityRole === "button");
    await act(async () => confirm.props.onPress());
    expect(phone.reads).toEqual([TASKS_PATH, MIMI_CHAT_PATH]);
    expect(phone.panel()?.title).toBe("任务与提醒");
    await act(async () => phone.panel()!.onClose());
    await act(async () => listener?.(response));
    expect(phone.panel()).toBeUndefined();
    expect(phone.resumes()).toBe(0);
    expect(phone.opened).toEqual([]);
  } finally {
    await phone.dispose();
    appState.emit("active");
  }
  expect(listener).toBeUndefined();
});
test("disconnect, source change, dismiss and notification disable cannot silently open the inbox", async () => {
  const phone = await harness();
  try {
    await phone.set("A");
    await act(async () => listener?.(notification("reminder", "initial")));
    await phone.set();
    expect(phone.panel()).toBeUndefined();
    await phone.set("A");
    expect(phone.panel()?.title).toBe("查看提醒");
    await phone.set("B");
    expect(phone.panel()).toBeUndefined();
    await act(async () => listener?.(notification("reminder", "cancel")));
    await act(async () => phone.panel()!.onBack());
    await phone.set("B", false);
    await act(async () => listener?.(notification("reminder", "disabled")));
    await phone.set("B");
    expect(phone.panel()).toBeUndefined();
    expect(phone.reads).toEqual([]);
    for (const kind of ["approval", "mimiReply", "mimiFailed"])
      await act(async () => listener?.(notification(kind)));
    expect(phone.opened).toEqual(["approval", "mimiReply", "mimiFailed"]);
    expect(phone.resumes()).toBe(3);
  } finally {
    await phone.dispose();
  }
});
