import type { WorkspaceVersionCheck, WorkspaceVersionChoice } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { RendererConfigurationTarget } from "./renderer-configuration.js";

export type { WorkspaceVersionCheck, WorkspaceVersionChoice };

export type WorkspaceVersionTarget = Exclude<RendererConfigurationTarget, { noRepo: true }>;

export type WorkspaceVersionRequest =
  | { action: "list"; target: WorkspaceVersionTarget }
  | { action: "check"; target: WorkspaceVersionTarget; token: string; requestId: string }
  | { action: "cancel"; requestId: string };

export type WorkspaceVersionResult = WorkspaceVersionChoice[] | WorkspaceVersionCheck | null;

export type WorkspaceVersionApi = (input: WorkspaceVersionRequest) => Promise<WorkspaceVersionResult>;
