import { FocusViews } from "./focus-views.js";
import {
  focusCommand,
  type FocusCommand,
  type FocusReply,
  type FocusUsageQuery,
  type FocusSummaryInput,
  type FocusSummaryReply,
  type FocusUsage,
  type FocusTaskInboxRequest,
} from "../../shared/focus-items.js";
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron";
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
  focus?: {
    call(input: FocusCommand): Promise<FocusReply>;
    summarize(input: FocusSummaryInput, signal: AbortSignal): Promise<FocusSummaryReply>;
    usage(input: FocusUsageQuery): Promise<FocusUsage>;
    authorize(record: TaskInboxRecordV1): Promise<boolean>;
    /** Operations that stay available while the task inbox is disabled. */
    actions?: Readonly<Record<string, (input: unknown) => unknown>>;
  },
): () => void {
  const channels: string[] = [];
  const focusActions = new Map<
    FocusTaskInboxRequest["operation"],
    (event: IpcMainInvokeEvent, input: unknown) => unknown
  >();
  const focusViews = new FocusViews();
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
  const openFocusAction = (input: unknown) => {
    const operation = isFocusRequest(input) ? input.operation : undefined;
    return typeof operation === "string" &&
      focus?.actions &&
      Object.hasOwn(focus.actions, operation)
      ? focus.actions[operation]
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
  if (focus) {
    const checkedView = (value: unknown) => {
      if (typeof value !== "string" || !/^[a-f0-9-]{36}$/.test(value))
        throw Error("Invalid Focus view");
      return value;
    };
    focusActions.set("view", (event, input) => {
      const command = input as { id?: unknown; visible?: unknown };
      const id = checkedView(command?.id);
      const sender = event.sender;
      if (command.visible !== true) {
        focusViews.hide(sender.id, id);
        return;
      }
      const frame = event.senderFrame;
      focusViews.show(sender.id, id, () => {
        if (sender.isDestroyed() || sender.mainFrame !== frame) return false;
        const win = windows().find((win) => !win.isDestroyed() && win.webContents === sender);
        return !!win && win.isVisible() && !win.isMinimized();
      });
    });
    focusActions.set("summary", (event, input) => {
      const request = input as { id?: unknown; automatic?: unknown };
      const id = checkedView(request?.id);
      return focusViews.summarize(
        event.sender.id,
        id,
        request.automatic === true,
        async () => {
          assertSender(event);
          const [state, snapshot] = await Promise.all([
            focus.call({ type: "list" }),
            service.reconcile("visible"),
          ]);
          if (!("items" in state)) throw Error("Invalid Focus summary state");
          const fact = async (record: TaskInboxRecordV1) => {
            if (!(await focus.authorize(record))) return undefined;
            return {
              key: record.taskKey,
              title: record.title.slice(0, 140),
              status: record.status,
              revision: record.sourceRevision,
              summary: record.summary?.slice(0, 210),
            };
          };
          const lookup = new Map(snapshot.records.map((record) => [record.taskKey, record]));
          const candidates = state.items.length
            ? []
            : (await Promise.all(snapshot.records.slice(0, 12).map(fact))).flatMap((item) =>
                item ? [item] : [],
              );
          const items = await Promise.all(
            state.items.slice(0, 6).map(async (item) => ({
              id: item.id,
              title: item.title,
              revision: item.revision,
              checklist: item.checklist.slice(0, 5),
              sources: (
                await Promise.all(
                  item.taskKeys.slice(0, 4).flatMap((key) => {
                    const record = lookup.get(key);
                    return record ? [fact(record)] : [];
                  }),
                )
              ).flatMap((source) => (source ? [source] : [])),
            })),
          );
          assertSender(event);
          return { items, candidates };
        },
        focus.summarize,
      );
    });
    focusActions.set("source", async (event, input) => {
      const key = checkedTaskText(input, "Focus source", 1100);
      const record = service.get(key);
      if (!record || !(await focus.authorize(record))) return null;
      assertSender(event);
      return record;
    });
    focusActions.set("sources", async (event, input) => {
      const query = parseTaskInboxListQuery(input);
      const page = await pages.list(
        event.senderFrame!,
        { ...query, limit: Math.min(query.limit ?? 40, 40), visibility: "visible" },
        () => assertSender(event),
      );
      const allowed = await Promise.all(page.records.map((record) => focus.authorize(record)));
      assertSender(event);
      return { ...page, records: page.records.filter((_record, index) => allowed[index]) };
    });
    focusActions.set("usage", (event, input) =>
      withCaller(event, async () => {
        if (input !== 7 && input !== 30 && input !== 90) throw Error("Invalid Focus period");
        const until = Date.now();
        const [state, snapshot] = await Promise.all([
          focus.call({ type: "list" }),
          service.reconcile("visible"),
        ]);
        if (!("items" in state)) throw Error("Invalid Focus replies");
        const records = snapshot.records.filter(
          (record): record is TaskInboxRecordV1 & { sessionId: string } => !!record.sessionId,
        );
        const sessionRecords = [
          ...new Map(records.map((record) => [record.sessionId, record])).values(),
        ];
        const allowed = new Set<string>();
        for (let i = 0; i < Math.min(sessionRecords.length, 512); i += 16) {
          assertSender(event);
          const group = sessionRecords.slice(i, Math.min(i + 16, 512));
          const permitted = await Promise.all(group.map((record) => focus.authorize(record)));
          group.forEach((record, index) => {
            if (permitted[index]) allowed.add(record.sessionId);
          });
        }
        const byKey = new Map(
          records
            .filter((record) => allowed.has(record.sessionId))
            .map((record) => [record.taskKey, record]),
        );
        const associations = state.items.flatMap((item) =>
          item.taskKeys.flatMap((key) => {
            const record = byKey.get(key);
            return record
              ? [
                  {
                    itemId: item.id,
                    sessionId: record.sessionId,
                    ...(record.source !== "session" && record.runId ? { runId: record.runId } : {}),
                  },
                ]
              : [];
          }),
        );
        assertSender(event);
        return focus.usage({
          since: until - input * 86400000,
          until,
          incomplete: sessionRecords.length > 512,
          allowedSessionIds: [...allowed],
          associations,
        });
      }),
    );
    focusActions.set("items", (event, input) =>
      withCaller(event, async () => {
        const command = focusCommand(input);
        const keys =
          command.type === "create"
            ? command.taskKeys
            : command.type === "edit"
              ? (command.attach ?? [])
              : [];
        if (keys.length) {
          await service.reconcile("visible");
          assertSender(event);
          for (const key of keys) {
            const record = service.get(key);
            if (!record || !(await focus.authorize(record)))
              throw Error("Focus source is no longer available");
          }
        }
        assertSender(event);
        const result = await focus.call(command);
        if ("status" in result && result.status === "saved") {
          for (const win of windows()) {
            if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
            try {
              win.webContents.send("taskInbox:focusChanged");
            } catch {
              /* Window closed. */
            }
          }
        }
        return result;
      }),
    );
  }
  handle("taskInbox:list", (event, input) =>
    pages.list(event.senderFrame!, parseTaskInboxListQuery(input), () => assertSender(event)),
  );
  handle(
    "taskInbox:intent",
    (event, input) => {
      if (isFocusRequest(input)) {
        const request = input;
        if (Object.keys(request).some((key) => !["type", "operation", "input"].includes(key)))
          throw Error("Invalid Focus task inbox request");
        const open = openFocusAction(request);
        if (open) return open(request.input);
        const action = focusActions.get(request.operation);
        if (!action) throw Error("Focus operation is unavailable");
        return action(event, request.input);
      }
      return withCaller(event, () =>
        service.applyIntent(parseTaskInboxIntent(input), () => assertSender(event)),
      );
    },
    (input) => !openFocusAction(input),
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
    focusViews.dispose();
    pages.clear();
    unsubscribe();
    for (const channel of channels) ipc.removeHandler(channel);
  };
}
