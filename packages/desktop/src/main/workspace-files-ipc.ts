import { BrowserWindow, dialog, ipcMain } from "electron";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import type { OpenPathOptions } from "../shared/open-path.js";
import type { CallShellBusiness } from "../shared/shell-business-contracts.js";
import { AppRendererNavigation } from "./app-renderer-navigation.js";
import { requireRendererProjectPath } from "./renderer-project-path.js";
import type { PtyStartRequest, TerminalCommands } from "../shared/pty.js";
import { registerLocalFilePreviewIpc } from "./local-file-preview-ipc.js";
import { registerProfilePluginExportIpc } from "./profile-plugin-export-ipc.js";
import { openExternal, revealInFinder, openPath, openInEditor } from "./desktop-services.js";
import { resolveRendererConfigurationTarget } from "./renderer-configuration-authority.js";

export interface WorkspaceFilesIpcDeps {
  turnHistory(
    event: IpcMainInvokeEvent,
    sessionId: string,
    action: "state" | "undo" | "redo",
  ): Promise<unknown>;
  terminal(
    event: Electron.IpcMainInvokeEvent,
    method: keyof TerminalCommands,
    params: Record<string, unknown>,
  ): Promise<unknown>;
  appRendererNavigation: AppRendererNavigation;
  mainWindows: Set<BrowserWindow>;
  /** Browser popout windows, which may open local pages as tabs. */
  isBrowserPopout?: (sender: WebContents) => boolean;
  business: CallShellBusiness;
  documentSignal(event: IpcMainInvokeEvent): AbortSignal;
  assertRendererSessionAccess: (sessionId: unknown, senderWebContentsId: number) => string;
}

/** Shell open/reveal, file and turn undo, terminal (pty) routes. */
export function registerWorkspaceFilesIpc(deps: WorkspaceFilesIpcDeps) {
  const { appRendererNavigation, mainWindows, assertRendererSessionAccess } = deps;
  ipcMain.handle("shell:openExternal", async (event, url: string) => {
    appRendererNavigation.assertSender(event);
    if (typeof url !== "string" || !url || url.length > 16_384 || url.includes("\0")) {
      throw new Error("openExternal requires a bounded url");
    }
    await openExternal(url);
  });

  ipcMain.handle("shell:revealInFinder", async (_e, p: string, cwd?: string) => {
    if (typeof p !== "string" || !p || p.length > 32_768 || p.includes("\0")) {
      throw new Error("revealInFinder requires a bounded path");
    }
    const authorizedCwd = cwd ? await requireRendererProjectPath(cwd) : undefined;
    await revealInFinder(p, authorizedCwd);
  });

  ipcMain.handle(
    "shell:openPath",
    async (_e, p: string, cwd?: string, options?: OpenPathOptions) => {
      if (typeof p !== "string" || !p || p.length > 32_768 || p.includes("\0")) {
        throw new Error("openPath requires a bounded path");
      }
      const authorizedCwd = cwd ? await requireRendererProjectPath(cwd) : undefined;
      return openPath(p, authorizedCwd, {
        requireFile: options?.requireFile === true,
        inApp: options?.inApp === true,
        webPage: options?.webPage === true,
      });
    },
  );

  ipcMain.handle("shell:openInEditor", async (_e, p: string, cwd?: string) => {
    if (typeof p !== "string" || !p || p.length > 32_768 || p.includes("\0")) {
      throw new Error("openInEditor requires a bounded path");
    }
    const authorizedCwd = cwd ? await requireRendererProjectPath(cwd) : undefined;
    return openInEditor(p, authorizedCwd);
  });

  ipcMain.handle("files:undo", (event, cwd: string, paths: string[]) =>
    deps.business("git/undoFiles", { cwd, paths }, deps.documentSignal(event)),
  );

  // Turn-level undo/redo via core FileHistory snapshots (keyed by sessionId, not
  // cwd). Always operates on the latest turn internally — see file-history-service.
  ipcMain.handle("files:turnUndoState", async (event, sessionId: unknown) => {
    return deps.turnHistory(
      event,
      assertRendererSessionAccess(sessionId, event.sender.id),
      "state",
    );
  });
  ipcMain.handle("files:undoTurn", async (event, sessionId: unknown) => {
    return deps.turnHistory(event, assertRendererSessionAccess(sessionId, event.sender.id), "undo");
  });
  ipcMain.handle("files:redoTurn", async (event, sessionId: unknown) => {
    return deps.turnHistory(event, assertRendererSessionAccess(sessionId, event.sender.id), "redo");
  });

  // Older/prefer-IPC workbenches still use the single Host-owned PTY registry.
  const sharedTerminal =
    (method: keyof TerminalCommands) => (event: IpcMainInvokeEvent, input: unknown) => {
      if (!input || typeof input !== "object" || Array.isArray(input))
        throw Error("Invalid shared terminal request");
      return deps.terminal(event, method, { ...input });
    };
  ipcMain.handle("pty:remoteList", sharedTerminal("pty/remoteList"));
  ipcMain.handle("pty:remoteAttach", sharedTerminal("pty/remoteAttach"));
  ipcMain.handle("pty:remoteDetach", sharedTerminal("pty/remoteDetach"));
  ipcMain.handle("pty:start", (event, input: PtyStartRequest) => {
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw Error("Invalid terminal options");
    return deps.terminal(event, "pty/start", { ...input });
  });
  ipcMain.handle("pty:write", (event, sessionId, data, reply) =>
    deps.terminal(event, "pty/write", { sessionId, data, reply: reply === true }),
  );
  ipcMain.handle("pty:resize", (event, sessionId, cols, rows) =>
    deps.terminal(event, "pty/resize", { sessionId, cols, rows }),
  );
  ipcMain.handle("pty:kill", (event, sessionId, opts) =>
    deps.terminal(event, "pty/kill", {
      sessionId,
      ...(opts && typeof opts === "object" && !Array.isArray(opts)
        ? {
            ...(typeof opts.historyKey === "string" ? { historyKey: opts.historyKey } : {}),
            ...(opts.probe === true ? { probe: true } : {}),
          }
        : {}),
    }),
  );

  // ── Filesystem reads — file-browser panel ──────────────────────────────────
  registerLocalFilePreviewIpc(
    ipcMain,
    (sender) =>
      [...mainWindows].some((window) => !window.isDestroyed() && window.webContents === sender),
    deps.isBrowserPopout,
  );
  registerProfilePluginExportIpc(
    ipcMain,
    dialog,
    BrowserWindow,
    (sender) =>
      [...mainWindows].some((window) => !window.isDestroyed() && window.webContents === sender),
    resolveRendererConfigurationTarget,
  );
}
