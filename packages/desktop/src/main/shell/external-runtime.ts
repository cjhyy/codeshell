import { bindHostedExternalRuntime } from "./hosted-external-runtime.js";
import { observeComputerUseRunControl } from "../computer-use/service.js";
import {
  createExternalRuntimeModule,
  type ExternalRuntimeModuleOptions,
} from "../external-runtime-module.js";
import { externalRuntimeMimiHost } from "../external-runtime-mimi-tools.js";
import { createExternalRuntimeBackgroundWork } from "../external-runtime-background-work.js";
import { webContents, type BrowserWindow } from "electron";
import { SettingsManager } from "@cjhyy/code-shell-core";
import type { createDesktopHost } from "../desktop-host/main.js";
import type { AgentBridge } from "../agent-bridge.js";
import { getTrustCachedSync } from "../trust-store.js";
import { getProjectStore } from "../project-store.js";
import { resolveNoRepoCwd } from "../no-repo-cwd.js";
import {
  beginBrowserRunForSession,
  cancelBrowserRunForSession,
  interactiveBrowserBridgeForSession,
} from "../browser-runtime/index.js";
import {
  externalRuntimeToolContextForSession,
  externalRuntimeWorkspaceForSession,
} from "../external-runtime-tool-context.js";
import type { ExternalApprovalEvent } from "../external-runtime-approvals.js";

export function createNativeExternalRuntime(deps: {
  host: Pick<
    ReturnType<typeof createDesktopHost>,
    "openExternalRuntimeControlPort" | "openExternalRuntimePort"
  >;
  bridge: () => AgentBridge;
  windows: Set<BrowserWindow>;
  onApproval(event: ExternalApprovalEvent): void;
  changed(sessionId: string, active: boolean, ownerId?: number): void;
  continued(id: string): void;
  notices: () => Parameters<typeof externalRuntimeMimiHost>[0];
}) {
  return createExternalRuntimeModule(() => {
    const externalBridge = deps.bridge();
    const options = {
      approvals: {
        windows: () => deps.windows,
        ownerWebContentsId: (sessionId) => externalBridge.panelOwnerWebContentsId(sessionId),
        onPendingChange: deps.onApproval,
      },
      service: {
        featureFlags: () => {
          const cwd = resolveNoRepoCwd();
          const settings = new SettingsManager(cwd, "full").getForScope("user") as {
            featureFlags?: Record<string, boolean>;
          };
          return settings.featureFlags ?? {};
        },
        ownerAlive: (id) => {
          const owner = webContents.fromId(id);
          return owner !== undefined && !owner.isDestroyed();
        },
        registerSession: (sessionId, cwd, webContentsId) =>
          externalBridge.registerExternalSession(sessionId, cwd, webContentsId),
        releaseSession: (sessionId) => externalBridge.releaseExternalSession(sessionId),
        readMainAuthority: (cwd) => {
          const resolved = getProjectStore().resolveExactRootSync(cwd);
          const projectBinding = resolved
            ? {
                projectId: resolved.project.id,
                mainRootId: resolved.mainRoot.id,
              }
            : undefined;
          return { projectBinding, projectTrusted: getTrustCachedSync(cwd) === "trusted" };
        },
        // Route events to the window that owns the session, not every window: a
        // second window showing a different session must not receive its stream.
        emit: (sessionId, event, queuedAtTerminal) => {
          externalBridge.ingestOwnedExternalEvent(sessionId, event, queuedAtTerminal);
        },
        sessionStateChanged: deps.changed,
        // The host seams the exposed tools need. `panels` points at the same
        // requestPanelHost the native protocol line reaches, so owner routing,
        // the timeout and invoke's fail-closed behaviour are shared rather than
        // reimplemented.
        toolContextOverrides: (sessionId) =>
          externalRuntimeToolContextForSession(
            externalBridge,
            sessionId,
            interactiveBrowserBridgeForSession(sessionId),
            externalRuntimeWorkspaceForSession(sessionId),
          ),
        backgroundWork: createExternalRuntimeBackgroundWork(),
        userTurnInterrupted: cancelBrowserRunForSession,
        userTurnStarted: (sessionId) => {
          observeComputerUseRunControl({ method: "agent/run", params: { sessionId } });
          beginBrowserRunForSession(sessionId);
          deps.continued(sessionId);
        },
        mimiTools: () => externalRuntimeMimiHost(deps.notices(), externalBridge),
      },
    } satisfies ExternalRuntimeModuleOptions;
    return {
      ...options,
      ...(process.env.CODESHELL_EXTERNAL_RUNTIME_HOST !== "0" && {
        hosted: bindHostedExternalRuntime(
          deps.host,
          options.service,
          (id) => !!interactiveBrowserBridgeForSession(id),
        ),
      }),
    };
  });
}
