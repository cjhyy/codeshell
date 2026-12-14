import type { RendererConfigurationTarget } from "./renderer-configuration.js";

export type WorkspaceVersionTarget = Exclude<RendererConfigurationTarget, { noRepo: true }>;

export type WorkspaceVersionRequest =
  | { action: "list"; target: WorkspaceVersionTarget }
  | { action: "check"; target: WorkspaceVersionTarget; token: string; requestId: string }
  | { action: "cancel"; requestId: string };

export interface WorkspaceVersionChoice {
  token: string;
  label: string;
  minimumVersion: string;
}

export type WorkspaceVersionCheck =
  | { status: "eligible" | "version-too-old"; version: string }
  | { status: "version-unknown" | "failed" };

export type WorkspaceVersionResult = WorkspaceVersionChoice[] | WorkspaceVersionCheck | null;

export type WorkspaceVersionApi = (input: WorkspaceVersionRequest) => Promise<WorkspaceVersionResult>;
