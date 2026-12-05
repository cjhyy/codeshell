import type {
  FocusCommand,
  FocusReply,
  FocusSummaryReply,
  FocusTaskInboxRequest,
  FocusUsage,
} from "../shared/focus-items.js";
import type { IpcRenderer, IpcRendererEvent } from "electron";
import type {
  TaskInboxRecordV1,
  TaskInboxQuery,
  TaskInboxListResult,
  TaskInboxAction,
  TaskInboxActionResult,
  TaskInboxIntent,
  TaskInboxIntentResult,
} from "../main/task-inbox/task-inbox-types";

export type {
  TaskInboxRecordV1,
  TaskInboxQuery,
  TaskInboxListResult,
  TaskInboxAction,
  TaskInboxActionResult,
  TaskInboxIntent,
  TaskInboxIntentResult,
  TaskInboxVisibility,
  TaskSource,
  TaskStatus,
} from "../main/task-inbox/task-inbox-types";

export interface TaskInboxApi {
  focusView?(id:string,visible:boolean):Promise<void>;
  focusSummary?(id:string,automatic:boolean):Promise<FocusSummaryReply|null>;
  focusUsage?(days:7|30|90): Promise<FocusUsage>;
  onFocusChanged?(listener: () => void): () => void;
  focusSource?(key: string): Promise<TaskInboxRecordV1 | null>;
  focusSources?(query?: TaskInboxQuery): Promise<TaskInboxListResult>;
  focus?(input: FocusCommand): Promise<FocusReply>;
  list(query?: TaskInboxQuery): Promise<TaskInboxListResult>;
  get(taskKey: string): Promise<TaskInboxRecordV1 | null>;
  act(input: {
    taskKey: string;
    action: TaskInboxAction;
    expectedRevision: string;
  }): Promise<TaskInboxActionResult>;
  intent(input: TaskInboxIntent): Promise<TaskInboxIntentResult>;
  onChanged(listener: (version: number) => void): () => void;
}

export function createTaskInboxApi(
  ipc: Pick<IpcRenderer, "invoke" | "on" | "removeListener">,
  reads: {
    list?: (
      query: TaskInboxQuery | undefined,
      fallback: TaskInboxApi["list"],
    ) => Promise<TaskInboxListResult>;
    get?: (taskKey: string, fallback: TaskInboxApi["get"]) => Promise<TaskInboxRecordV1 | null>;
  } = {},
): TaskInboxApi {
  const listIpc: TaskInboxApi["list"] = (query) => ipc.invoke("taskInbox:list", query);
  const getIpc: TaskInboxApi["get"] = (taskKey) => ipc.invoke("taskInbox:get", taskKey);
  const sendIntent = (input: TaskInboxIntent | FocusTaskInboxRequest) =>
    ipc.invoke("taskInbox:intent", input);
  const focus = (operation: FocusTaskInboxRequest["operation"], input: unknown) =>
    sendIntent({ type: "focus", operation, input });
  const { list, get } = reads;
  return {
    focusView: (id, visible) => focus("view", { id, visible }),
    focusSummary: (id, automatic) => focus("summary", { id, automatic }),
    focusUsage: (days) => focus("usage", days),
    onFocusChanged: (listener) => {
      const changed = () => listener();
      ipc.on("taskInbox:focusChanged", changed);
      return () => ipc.removeListener("taskInbox:focusChanged", changed);
    },
    focusSource: (key) => focus("source", key),
    focusSources: (query) => focus("sources", query),
    focus: (input) => focus("items", input),
    list: list ? (query) => list(query, listIpc) : listIpc,
    get: get ? (key) => get(key, getIpc) : getIpc,
    intent: sendIntent,
    act: (input) => ipc.invoke("taskInbox:act", input),
    onChanged(listener) {
      const handler = (_event: IpcRendererEvent, version: number) => {
        if (Number.isSafeInteger(version) && version >= 0) listener(version);
      };
      ipc.on("taskInbox:changed", handler);
      return () => ipc.removeListener("taskInbox:changed", handler);
    },
  };
}
