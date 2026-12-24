import type { MimiCronCalls } from "@cjhyy/code-shell-pet/host";
import type {
  AutomationSummary,
  CreateAutomationInput,
  UpdateAutomationInput,
} from "../../main/automation-service.js";
import type { PanelAutomationScope } from "@cjhyy/code-shell-server/panels";
import type { PluginAutomationInput, PluginAutomationSummary } from "@cjhyy/code-shell-core/plugin";

export interface NativePluginAutomationRequest {
  installKey: string;
  digest: string;
  sessionId: string;
  requestId: string;
  expiresAtMs: number;
  operation: { method: "list" } | { method: "create"; input: PluginAutomationInput };
}

export interface CronCalls extends MimiCronCalls {
  list: { input: undefined; result: AutomationSummary[] };
  get: { input: string; result: AutomationSummary | null };
  create: { input: CreateAutomationInput; result: AutomationSummary };
  update: {
    input: { id: string; patch: UpdateAutomationInput; scope?: { resumeSessionId: string } };
    result: AutomationSummary | null;
  };
  forSession: { input: string; result: AutomationSummary[] };
  delete: { input: string; result: boolean };
  pause: { input: string; result: boolean };
  resume: { input: string; result: boolean };
  runNow: { input: string; result: boolean };
  cancel: { input: string; result: boolean };
  reload: { input: undefined; result: void };
  nativePlugin: {
    input: NativePluginAutomationRequest & { grantId: string };
    result: PluginAutomationSummary | PluginAutomationSummary[];
  };
  template: {
    input: {
      installKey: string;
      templateId: string;
      expectedRevision: string;
      workspace: string | { cwd?: string; projectId?: string; rootId?: string };
    };
    result: AutomationSummary;
  };
  panel: {
    input: {
      grantId: string;
      scope: Pick<PanelAutomationScope, "appId" | "cwd" | "sessionId" | "revision">;
      method: string;
      params?: unknown;
    };
    result: unknown;
  };
}

export type CronCommand = {
  [K in keyof CronCalls]: { method: K; input: CronCalls[K]["input"] };
}[keyof CronCalls];
