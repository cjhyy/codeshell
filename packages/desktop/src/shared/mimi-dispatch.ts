import type {
  PetDispatchCommand,
  PetDispatchOptions,
  PetDispatchService,
} from "../main/pet/pet-dispatch-service.js";
export type MimiDispatchService = Pick<
  PetDispatchService,
  | "requestImmediateDelegation"
  | "readSessions"
  | "getSessionId"
  | "dispatch"
  | "reportSessionMessage"
  | "reportLongTaskClosure"
  | "wakeFollowUp"
>;
export type NativeMimiServices = Required<
  Pick<
    PetDispatchOptions,
    | "worker"
    | "externalRuntime"
    | "segmentController"
    | "taskInbox"
    | "validateFollowUpContinuation"
    | "recentProactive"
    | "noticeState"
    | "noticeTurns"
    | "hostActions"
    | "listFollowUps"
    | "listOutboundTargets"
    | "replyAttachmentRoots"
    | "listWorkspaces"
  >
> & {
  hostCwd: string;
  listExecutionTargets?: PetDispatchOptions["listExecutionTargets"];
  appearance?(): string;
  remoteContext(): ReturnType<
    typeof import("../main/pet/pet-memory-host.js").petRemoteMemoryContext
  >;
};
export interface DispatchConfiguration {
  hostCwd: string;
  actions: string[];
}
type ChatCommand = Extract<PetDispatchCommand, { type: "chat" }>;
export type WiredMimiCommand =
  | Exclude<PetDispatchCommand, ChatCommand>
  | Omit<ChatCommand, "onAdmitted">;
