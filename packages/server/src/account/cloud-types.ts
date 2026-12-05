import type { CloudSandboxFork } from "./cloud-sandbox-fork.js";

/** Public Cloud management contract. All credentials and browser cookies remain in Main. */
export interface CloudProject {
  id: string;
  name: string;
  status: "stopped" | "starting" | "running" | "stopping" | "error";
  generation: number;
  createdAt: number;
  updatedAt: number;
  error?: string;
}

type CloudManagementIdentity = {
  accountOrigin: string;
  accountId: string;
  cloudOrigin: string;
};

export type CloudSandboxForkDraft = CloudManagementIdentity & {
  action: "forkTask";
  sessionId: string;
  taskId: string;
  prompt: string;
  context: string;
};

export type CloudManagementRequest = CloudManagementIdentity &
  (
    | { action: "list" }
    | { action: "logout" }
    | { action: "create"; name: string }
    | { action: "start" | "stop" | "open"; projectId: string }
    | {
        action: "forkTask";
        taskId: string;
        prompt: string;
        context: string;
        repository: string;
        fork: CloudSandboxFork;
      }
  );

export type CloudManagementResult =
  | {
      action: "list";
      available: boolean;
      error?: string;
      projects: CloudProject[];
      oneShotTasks?: true;
      sandboxOnly?: true;
    }
  | { action: "create" | "start" | "stop"; project: CloudProject }
  | { action: "open"; project: CloudProject; address: string }
  | { action: "logout"; revoked: true }
  | { action: "forkTask"; taskId: string; state: "running" | "succeeded" | "failed" | "cancelled" };

export interface CloudWorkbenchApi {
  (address: string): Promise<{ address: string }>;
  (input: CloudManagementRequest | CloudSandboxForkDraft): Promise<CloudManagementResult>;
}
