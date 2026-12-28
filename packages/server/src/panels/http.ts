import type { IncomingMessage, ServerResponse } from "node:http";
import { createPanelManagementHttp, type PanelManagementHttpOptions } from "./management-http.js";
import type { PanelDirectoryAuthorizer } from "./directory-bookmarks.js";
import type { SharedPanelToolHost } from "./shared-tool-jobs.js";
import type { PanelAutomationHost } from "./automations.js";
import { createPanelRuntime, panelWebCompatibility } from "./runtime.js";
import { createPanelAgentTaskHost, type PanelAgentTaskHostOptions } from "./agent-task-host.js";
import type { PanelProjectScopeBinding } from "./project-scope.js";

export function createPanelHttp(
  options: PanelManagementHttpOptions & {
    dataDir: string;
    traceStorageDir?: string;
    host: "hub" | "desktop";
    isWorkspaceTrusted(path: string): boolean;
    projectScope?: () => Promise<PanelProjectScopeBinding | undefined>;
    publicPathPrefix?: string;
    agentTaskOptions?: PanelAgentTaskHostOptions;
    sharedToolJobs?: SharedPanelToolHost;
    automations?: PanelAutomationHost;
    authorizePanelDirectory?: PanelDirectoryAuthorizer;
  },
) {
  // Embedded Desktop hosts opt in once their native coordinator and protocol
  // implement the same selection. The current Desktop composition does so.
  const projectPackages = options.projectPackages ?? options.host === "hub";
  const management = createPanelManagementHttp({
    ...options,
    projectPackages,
    compatibility:
      options.compatibility ??
      ((app) =>
        panelWebCompatibility(app, {
          automations: !!options.automations,
          automationsUnavailable: options.automations?.unavailable?.(),
        })),
    onChanged: async (id, kind) => {
      try {
        await runtime?.invalidate(id);
      } finally {
        await options.onChanged?.(id, kind);
      }
    },
  });
  const runtime = createPanelRuntime({
    ...options,
    projectPackages,
    snapshot: management.service.snapshot,
    runtimePanel: management.service.runtimePanel,
    createAgentTasks: (hooks) =>
      createPanelAgentTaskHost({ ...options.agentTaskOptions, ...hooks }),
  });
  return {
    service: management.service,
    activeTaskCount: runtime.activeTaskCount,
    panelAction: runtime.panelAction,
    invalidate: runtime.invalidate,
    ownsAssets: runtime.ownsAssets,
    handleAssets: runtime.handleAssets,
    async handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
      return (await runtime.handle(request, response)) || management.handle(request, response);
    },
    cancelOwner(owner: string) {
      runtime.cancelOwner(owner);
      management.cancelOwner(owner);
    },
    async close() {
      await runtime.close();
      management.close();
    },
  };
}
