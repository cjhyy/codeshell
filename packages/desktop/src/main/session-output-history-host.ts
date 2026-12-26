import type { BrowserWindow, IpcMain } from "electron";
import type { AgentBridge } from "./agent-bridge.js";
import type { ExternalRuntimeControl } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { registerActivityHistoryIpc } from "./activity-history-ipc.js";
import { mobileSessionCommandAuthority } from "./mobile-remote/output-recovery-authority.js";
import {
  SessionOutputHistoryRecovery,
  type OutputHistoryRecoveryAuthorization,
  type OutputHistoryRecoveryCaller,
} from "./session-output-history-recovery.js";
import { acquireHostedOutputHistoryRecovery } from "./session-output-history-lease.js";
import { registerSessionOutputHistoryIpc } from "./session-output-history-ipc.js";
import { assertDesktopSessionId } from "./session-validation.js";

type TrustedWindow = Pick<BrowserWindow, "isDestroyed" | "webContents">;
type OwnerBridge = Pick<AgentBridge, "panelOwnerWebContentsId" | "sessionPanelOwnerRevision">;
interface DesktopAuthorityDeps {
  windows: () => Iterable<TrustedWindow>;
  bridge: () => OwnerBridge | null;
  /** Synthetic-test seam; production uses physical Session and mounted-workspace evidence. */
  workspace?: typeof mobileSessionCommandAuthority;
}

/** Read an inactive local Session without claiming or changing its existing owner. */
export function createDesktopOutputRecoveryAuthorizer(deps: DesktopAuthorityDeps) {
  return async (
    sessionId: string,
    caller: Extract<OutputHistoryRecoveryCaller, { kind: "desktop" }>,
  ): Promise<OutputHistoryRecoveryAuthorization> => {
    assertDesktopSessionId(sessionId);
    const window = [...deps.windows()].find(
      (candidate) => candidate.webContents.id === caller.webContentsId,
    );
    const frame = window?.webContents.mainFrame;
    const bridge = deps.bridge();
    const owner = bridge?.panelOwnerWebContentsId(sessionId);
    const ownerRevision = bridge?.sessionPanelOwnerRevision(sessionId);
    const assertOwner = () => {
      if (
        !window ||
        ![...deps.windows()].includes(window) ||
        window.isDestroyed() ||
        window.webContents.isDestroyed() ||
        !frame ||
        window.webContents.mainFrame !== frame ||
        deps.bridge() !== bridge ||
        bridge?.panelOwnerWebContentsId(sessionId) !== owner ||
        bridge?.sessionPanelOwnerRevision(sessionId) !== ownerRevision ||
        (owner !== undefined && owner !== caller.webContentsId)
      )
        throw new Error("Output history recovery window or Session owner changed");
    };
    assertOwner();
    // Recovery is for exactly the Sessions whose record is incomplete; that
    // must not read as a lost connection or a revoked workspace.
    const workspace = await (deps.workspace ?? mobileSessionCommandAuthority)(
      sessionId,
      false,
      false,
      true,
    );
    const assertCurrent = () => {
      assertOwner();
      workspace.assertCurrent();
    };
    assertCurrent();
    return {
      // Internal quiescing may retire runtime allocations. Those revisions are
      // deliberately absent: this key binds only caller, owner and physical workspace.
      key: JSON.stringify(["desktop", caller.webContentsId, owner, ownerRevision, workspace.stamp]),
      ownerWebContentsId: owner,
      projectId: workspace.projectId,
      assertCurrent,
    };
  };
}

interface MobileRecoveryHost {
  setOutputHistoryRecoveryService(service: SessionOutputHistoryRecovery): void;
  authorizeOutputHistoryRecovery(
    sessionId: string,
    caller: Extract<OutputHistoryRecoveryCaller, { kind: "mobile" }>,
  ): Promise<OutputHistoryRecoveryAuthorization>;
  retireOutputHistorySession(sessionId: string): void | Promise<void>;
}

/** Every open Desktop projection must retire the previous journal domain. */
export function broadcastOutputHistoryReset(
  windows: Iterable<Pick<BrowserWindow, "isDestroyed" | "webContents">>,
  sessionId: string,
): void {
  for (const window of windows) {
    if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
    try {
      window.webContents.send("sessions:outputHistoryReset", { sessionId });
    } catch {
      // One closing renderer must not prevent other windows from retiring.
    }
  }
}

/** Keep history IPC and the shared recovery service composition out of index.ts. */
export function registerDesktopOutputHistoryHost(deps: {
  ipcMain: Pick<IpcMain, "handle" | "removeHandler">;
  windows: () => BrowserWindow[];
  historyWindows: () => BrowserWindow[];
  archive?: Parameters<typeof registerActivityHistoryIpc>[2];
  confirmRecoveryHold: (sessionId: string, token: string) => Promise<() => void>;
  outputRecoveryRegistration: (
    request:
      | { action: "pending" | "repair"; sessionId: string }
      | {
          action: "prepare" | "settle";
          sessionId: string;
          token: string;
          projectId: string | null;
          planId?: string;
        },
  ) => Promise<unknown>;
  activityHost: Parameters<typeof registerActivityHistoryIpc>[3];
  bridge: () => AgentBridge | null;
  external: () => ExternalRuntimeControl | null;
  mobile: MobileRecoveryHost;
  registerCleanup?: (cleanup: () => Promise<void>) => void;
}): SessionOutputHistoryRecovery {
  const desktop = createDesktopOutputRecoveryAuthorizer(deps);
  // The Host checks the same token it confirmed for the held fence.
  const held = new Map<string, string>();
  const service = new SessionOutputHistoryRecovery({
    bridge: deps.bridge,
    external: deps.external,
    acquireFence: (sessionId) =>
      acquireHostedOutputHistoryRecovery(sessionId, async (id, token) => {
        const release = await deps.confirmRecoveryHold(id, token);
        held.set(id, token);
        return () => {
          if (held.get(id) === token) held.delete(id);
          release();
        };
      }),
    repair: (sessionId) => deps.outputRecoveryRegistration({ action: "repair", sessionId }),
    registration: {
      pending: async (sessionId) =>
        (await deps.outputRecoveryRegistration({ action: "pending", sessionId })) === true,
      async change(action, sessionId, projectId, planId) {
        const token = held.get(sessionId);
        if (!token) throw Error("Output recovery fence is not held");
        return String(
          await deps.outputRecoveryRegistration({ action, sessionId, token, projectId, planId }),
        );
      },
    },
    authorize: (sessionId, caller) =>
      caller.kind === "desktop"
        ? desktop(sessionId, caller)
        : deps.mobile.authorizeOutputHistoryRecovery(sessionId, caller),
    retire: async (sessionId) => {
      await deps.mobile.retireOutputHistorySession(sessionId);
      broadcastOutputHistoryReset(deps.windows(), sessionId);
    },
  });
  deps.mobile.setOutputHistoryRecoveryService(service);
  const history = registerActivityHistoryIpc(
    deps.ipcMain,
    deps.historyWindows,
    deps.archive,
    deps.activityHost,
  );
  deps.registerCleanup?.(() => history.dispose());
  registerSessionOutputHistoryIpc(deps.ipcMain, deps.windows, service);
  return service;
}
