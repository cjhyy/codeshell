import type { FocusCommand, FocusReply, FocusUsage, FocusSummaryReply } from "../shared/focus-items.js";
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
  const { list, get } = reads;
  return {
    focusView: (id,visible)=>ipc.invoke("taskInbox:focusView",{id,visible}),
    focusSummary: (id,automatic)=>ipc.invoke("taskInbox:focusSummary",{id,automatic}),
    focusUsage: days => ipc.invoke("taskInbox:focusUsage",days),
    onFocusChanged: (listener) => {
      const changed = () => listener();
      ipc.on("taskInbox:focusChanged", changed);
      return () => ipc.removeListener("taskInbox:focusChanged", changed);
    },
    focusSource: (key) => ipc.invoke("taskInbox:focusSource", key),
    focusSources: (query) => ipc.invoke("taskInbox:focusSources", query),
    focus: (input) => ipc.invoke("taskInbox:focus", input),
    list: list ? (query) => list(query, listIpc) : listIpc,
    get: get ? (key) => get(key, getIpc) : getIpc,
    intent: (input) => ipc.invoke("taskInbox:intent", input),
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
