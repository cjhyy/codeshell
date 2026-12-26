import {
  bindHostedExternalRuntime,
  type ExternalRuntimeNativeServices,
} from "./hosted-external-runtime.js";
import { observeComputerUseRunControl } from "../computer-use/service.js";
import { createExternalRuntimeModule } from "../external-runtime-module.js";
import { externalRuntimeMimiHost } from "../external-runtime-mimi-tools.js";
import { webContents, type BrowserWindow } from "electron";
import { SettingsManager } from "@cjhyy/code-shell-core";
import type { createDesktopHost } from "../desktop-host/main.js";
import type { AgentBridge } from "../agent-bridge.js";
import { getTrustCachedSync } from "@cjhyy/code-shell-host/project-trust";
import { getProjectStore } from "../project-store.js";
import { resolveNoRepoCwd } from "@cjhyy/code-shell-core/internal";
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
import { approvalLogSink } from "../../shared/approval-log.js";
import { dlog } from "../desktop-logger.js";

export function createNativeExternalRuntime(deps: {
  host: Pick<
    ReturnType<typeof createDesktopHost>,
    "openExternalRuntimeControlPort" | "openExternalRuntimePort" | "callBusiness"
  >;
  bridge: () => AgentBridge;
  windows: Set<BrowserWindow>;
  onApproval(event: ExternalApprovalEvent): void;
  changed(sessionId: string, active: boolean, ownerId?: number): void;
  continued(id: string): void;
  goalRead(id: string): void;
  notices: () => Parameters<typeof externalRuntimeMimiHost>[0];
  readNotice: () => Parameters<typeof externalRuntimeMimiHost>[2];
}) {
  return createExternalRuntimeModule(() => {
    const externalBridge = deps.bridge();
    const services: ExternalRuntimeNativeServices = {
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
      userTurnInterrupted: cancelBrowserRunForSession,
      // One Session has one live run. Claiming `runId` while the worker still
      // runs it would orphan that run's output (no durable cursor left for it).
      assertRunAdmissible: (sessionId) => {
        if (externalBridge.nativeRunActive(sessionId))
          throw new Error("该会话正在执行上一轮任务，请等待本轮结束或先停止后再发送。");
      },
      userTurnStarted: (sessionId) => {
        observeComputerUseRunControl({ method: "agent/run", params: { sessionId } });
        beginBrowserRunForSession(sessionId);
        deps.continued(sessionId);
      },
      mimiTools: () => externalRuntimeMimiHost(deps.notices(), externalBridge, deps.readNotice()),
    };
    return {
      approvals: {
        windows: () => deps.windows,
        ownerWebContentsId: (sessionId) => externalBridge.panelOwnerWebContentsId(sessionId),
        onPendingChange: deps.onApproval,
        approvalLog: approvalLogSink(deps.host.callBusiness, (error) =>
          dlog("external-runtime", "approval.log_failed", { error: String(error) }),
        ),
      },
      hosted: bindHostedExternalRuntime(
        deps.host,
        services,
        (id) => !!interactiveBrowserBridgeForSession(id),
        deps.goalRead,
        (sessionId, panelId, toolName, signal) =>
          externalBridge.panelToolDeclarationForSession(sessionId, panelId, toolName, signal),
      ),
    };
  });
}
