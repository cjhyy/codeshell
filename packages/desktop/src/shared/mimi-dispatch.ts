import type {
  PetDispatchCommand,
  PetDispatchOptions,
  PetDispatchService,
  PetHostActionExecutor,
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
type NativeWorkerRequest = NativeMimiServices["worker"]["requestWorker"];
type NativeRuntime = NativeMimiServices["externalRuntime"];
type NativeSegments = NativeMimiServices["segmentController"];
type NativeResetContext = NonNullable<NativeRuntime["resetContext"]>;
/** What the hosted dispatcher calls back into the native process for. */
export interface MimiNativeMethods {
  worker(
    method: string,
    params: Record<string, unknown>,
    options: Omit<Parameters<NativeWorkerRequest>[2], "onSteerReady">,
    readinessToken?: string,
  ): ReturnType<NativeWorkerRequest>;
  appearance(): string;
  externalRun: NativeRuntime["run"];
  externalStop: NativeRuntime["stop"];
  externalReset(
    ...args: Parameters<NativeResetContext>
  ): ReturnType<NativeResetContext> | undefined;
  clear(): ReturnType<NonNullable<NativeSegments["requestContextClear"]>> | undefined;
  begin: NativeSegments["beginTurn"];
  complete: NativeSegments["completeSegmentClosure"];
  closeDelegation: NativeSegments["onDelegationClosed"];
  taskInbox: NativeMimiServices["taskInbox"];
  validateContinuation: NativeMimiServices["validateFollowUpContinuation"];
  recentProactive: NativeMimiServices["recentProactive"];
  noticeState: NativeMimiServices["noticeState"];
  owner: NativeMimiServices["noticeTurns"]["isOwnerConversation"];
  gateBegin(
    sessionId: string,
    allowed: boolean,
    token: string,
  ): ReturnType<NativeMimiServices["noticeTurns"]["begin"]>;
  gateEnd(
    sessionId: string,
    token: string,
  ): ReturnType<NativeMimiServices["noticeTurns"]["end"]> | undefined;
  action(
    kind: string,
    ...args: Parameters<PetHostActionExecutor>
  ): ReturnType<PetHostActionExecutor>;
  followUps: NativeMimiServices["listFollowUps"];
  targets: NativeMimiServices["listOutboundTargets"];
  roots: NativeMimiServices["replyAttachmentRoots"];
  workspaces: NativeMimiServices["listWorkspaces"];
  executionTargets(): Promise<
    Awaited<ReturnType<NonNullable<NativeMimiServices["listExecutionTargets"]>>>
  >;
  remoteContext: NativeMimiServices["remoteContext"];
  gatewaySubmitted(id: string): void;
  gatewayAttachmentsSent(id: string): Promise<void>;
}
export interface DispatchConfiguration {
  hostCwd: string;
  actions: string[];
}
type ChatCommand = Extract<PetDispatchCommand, { type: "chat" }>;
export type WiredMimiCommand =
  | Exclude<PetDispatchCommand, ChatCommand>
  | Omit<ChatCommand, "onAdmitted">;
