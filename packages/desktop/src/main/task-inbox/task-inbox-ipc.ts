import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron";
import type { FocusTaskInboxRequest } from "@cjhyy/code-shell-pet/browser";
import { createTaskInboxPages } from "./task-inbox-pages.js";
import type {
  TaskInboxIntent,
  TaskInboxIntentResult,
  TaskInboxVisibility,
  TaskInboxActionRequest,
  TaskInboxActionResult,
  TaskInboxListQuery,
  TaskInboxListResult,
  TaskInboxRecordV1,
  TaskInboxSnapshot,
} from "./task-inbox-types.js";

export interface TaskInboxIpcService {
  list(query?: TaskInboxListQuery): TaskInboxListResult;
  get(taskKey: string): TaskInboxRecordV1 | undefined;
  applyIntent(input: TaskInboxIntent, assertCurrent: () => void): Promise<TaskInboxIntentResult>;
  reconcile(visibility?: TaskInboxVisibility): Promise<TaskInboxSnapshot>;
  subscribe(listener: (snapshot: TaskInboxSnapshot) => void): () => void;
  act(
    request: TaskInboxActionRequest,
    context: { webContentsId: number; assertCurrent?: () => void },
  ): Promise<TaskInboxActionResult>;
}

export { parseTaskInboxListQuery } from "./task-inbox-types.js";
export { parseTaskInboxActionRequest as parseTaskInboxAction } from "./task-inbox-types.js";
import {
  parseTaskInboxListQuery,
  parseTaskInboxActionRequest,
  checkedTaskText,
  parseTaskInboxIntent,
} from "./task-inbox-types.js";

/** Private local data and controls are available only to application top frames. */
export function registerTaskInboxIpc(
  ipc: Pick<IpcMain, "handle" | "removeHandler">,
  windows: () => BrowserWindow[],
  service: TaskInboxIpcService,
  enabled: () => boolean = () => true,
  validateFrame?: (event: IpcMainInvokeEvent) => void,
  withCaller: <T>(event: IpcMainInvokeEvent, work: () => T) => T = (_event, work) => work(),
  /** The Mimi workbench's Focus operations. None of them needs the task inbox. */
  focus?: {
    actions: Readonly<
      Partial<Record<FocusTaskInboxRequest["operation"], (input: unknown) => unknown>>
    >;
  },
): () => void {
  const channels: string[] = [];
  const pages = createTaskInboxPages((visibility) => service.reconcile(visibility));
  const assertFrame = (event: IpcMainInvokeEvent) => {
    if (
      !event.senderFrame ||
      !windows().some((window) => !window.isDestroyed() && window.webContents === event.sender) ||
      event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.detached
    ) {
      throw new Error("Task inbox requires an application window");
    }
    validateFrame?.(event);
  };
  const assertSender = (event: IpcMainInvokeEvent) => {
    assertFrame(event);
    if (!enabled()) throw new Error("Task inbox is disabled");
  };
  const isFocusRequest = (input: unknown): input is FocusTaskInboxRequest =>
    !!input && typeof input === "object" && "type" in input && input.type === "focus";
  /** The Mimi workbench's Focus operation this request names, if it names one. */
  const focusAction = (request: FocusTaskInboxRequest) => {
    const operation: unknown = request.operation;
    return typeof operation === "string" && focus && Object.hasOwn(focus.actions, operation)
      ? focus.actions[operation as FocusTaskInboxRequest["operation"]]
      : undefined;
  };
  const handle = (
    channel: string,
    action: (event: IpcMainInvokeEvent, input: unknown) => unknown,
    needsInbox: (input: unknown) => boolean = () => true,
  ) => {
    channels.push(channel);
    ipc.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      assertFrame(event);
      if (needsInbox(args[0]) && !enabled()) throw new Error("Task inbox is disabled");
      if (args.length > 1) throw new Error("Invalid task inbox arguments");
      return action(event, args[0]);
    });
  };
  handle("taskInbox:list", (event, input) =>
    pages.list(event.senderFrame!, parseTaskInboxListQuery(input), () => assertSender(event)),
  );
  handle(
    "taskInbox:intent",
    (event, input) => {
      if (isFocusRequest(input)) {
        if (Object.keys(input).some((key) => !["type", "operation", "input"].includes(key)))
          throw Error("Invalid Focus task inbox request");
        const action = focusAction(input);
        if (!action) throw Error("Focus operation is unavailable");
        return action(input.input);
      }
      return withCaller(event, () =>
        service.applyIntent(parseTaskInboxIntent(input), () => assertSender(event)),
      );
    },
    // Focus belongs to the Mimi workbench; it works with the task inbox off.
    (input) => !isFocusRequest(input),
  );
  handle("taskInbox:get", (_event, input) => {
    const key = checkedTaskText(input, "key", 1100);
    return service.get(key) ?? null;
  });
  handle("taskInbox:act", (event, input) =>
    service.act(parseTaskInboxActionRequest(input), {
      webContentsId: event.sender.id,
      assertCurrent: () => assertSender(event),
    }),
  );
  const unsubscribe = service.subscribe((snapshot) => {
    if (!enabled()) return;
    for (const window of windows()) {
      if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
      try {
        window.webContents.send("taskInbox:changed", snapshot.version);
      } catch {
        // A closing window cannot make a task projection update fail.
      }
    }
  });
  return () => {
    pages.clear();
    unsubscribe();
    for (const channel of channels) ipc.removeHandler(channel);
  };
}
