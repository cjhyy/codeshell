import { startExternalRendererSession } from "./external-runtime-renderer-start.js";
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron";
import type { ExternalRuntimeControl, ExternalRuntimeMirror } from "./external-runtime-control.js";
import {
  ExternalRuntimeApprovals,
  parseExternalApprovalDecision,
} from "./external-runtime-approvals.js";
import type { CallShellBusiness } from "../shared/shell-business-contracts.js";
import { createExternalRendererCommands } from "./external-runtime-renderer-commands.js";
import type { ReadExternalRuntimeSessionContext } from "./external-runtime-session-context.js";
import type { ExternalRendererMethod } from "../shared/external-runtime-rpc.js";
export {
  MAX_EXTERNAL_RUNTIME_TEXT_CHARS,
  MAX_EXTERNAL_RUNTIME_CONTEXT_CHARS,
  MAX_EXTERNAL_RUNTIME_ATTACHMENTS,
  MAX_EXTERNAL_RUNTIME_ID_CHARS,
} from "./external-runtime-renderer-commands.js";

export interface ExternalRuntimeIpcDeps {
  callBusiness: CallShellBusiness;
  readSessionContext: ReadExternalRuntimeSessionContext;
  externalRuntimeControl: () => ExternalRuntimeControl | null;
  externalRuntimeMirror: Pick<ExternalRuntimeMirror, "getCwd" | "hasSession">;
  externalRuntimeApprovals: () => ExternalRuntimeApprovals | null;
}

/** External Agent Runtime (Codex / Claude Code) session routes; ownership comes from the sender. */
export function registerExternalRuntimeIpc(deps: ExternalRuntimeIpcDeps) {
  // The login shell and managed Node directories can be discovered after the utility
  // starts. Only this native adapter supplies the search path to the private route.
  const search = () => ({ searchPath: process.env.PATH ?? "" });
  const externalRuntimeModelService = {
    list: () =>
      deps.externalRuntimeControl()
        ? deps.callBusiness("external-runtime/models", search())
        : Promise.resolve([]),
  };
  ipcMain.handle("externalRuntime:available", () =>
    deps.externalRuntimeControl() ? deps.callBusiness("external-runtime/available", search()) : [],
  );
  ipcMain.handle("externalRuntime:models", () => externalRuntimeModelService.list());

  const run = createExternalRendererCommands(deps);
  const runWorkbench = (
    method: ExternalRendererMethod,
    payload: Record<string, unknown>,
    ownerId: number,
    check: () => void,
  ) =>
    method === "external/start"
      ? startExternalRendererSession(
          deps.externalRuntimeControl(),
          payload,
          ownerId,
          check,
          deps.readSessionContext,
        )
      : run(method, payload, ownerId, check);
  const invoke = (
    event: IpcMainInvokeEvent,
    method: ExternalRendererMethod,
    payload: Record<string, unknown>,
  ) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner || owner.isDestroyed()) throw Error("External runtime requires a live workbench");
    const frame = event.senderFrame;
    const check = () => {
      if (!frame || frame.isDestroyed() || owner.isDestroyed() || event.sender.mainFrame !== frame)
        throw Error("Workbench document changed");
    };
    return runWorkbench(method, payload, owner.webContents.id, check);
  };
  ipcMain.handle("externalRuntime:start", (e, p) => invoke(e, "external/start", p));
  ipcMain.handle("externalRuntime:send", (e, p) => invoke(e, "external/send", p));
  ipcMain.handle("externalRuntime:interrupt", (e, sessionId, options) =>
    invoke(e, "external/interrupt", {
      keepGoal: options?.keepGoal,
      ifOwned: options?.ifOwned,
      sessionId,
    }),
  );
  ipcMain.handle(
    "externalRuntime:answerRunningGoal",
    (e, sessionId, key, answer, clientMessageId) =>
      invoke(e, "external/answerRunningGoal", { sessionId, key, answer, clientMessageId }),
  );
  ipcMain.handle("externalRuntime:yieldGoal", (e, sessionId) =>
    invoke(e, "external/yieldGoal", { sessionId }),
  );
  ipcMain.handle("externalRuntime:stop", (e, sessionId) =>
    invoke(e, "external/stop", { sessionId }),
  );
  /** The renderer answering a prompt this session's runtime is parked on. */
  ipcMain.handle(
    "externalRuntime:approvalDecision",
    (event, payload: { requestId?: unknown; approved?: unknown; [key: string]: unknown }) => {
      const requestId = typeof payload?.requestId === "string" ? payload.requestId : "";
      const settled =
        requestId &&
        deps
          .externalRuntimeApprovals()
          ?.settle(requestId, parseExternalApprovalDecision(payload), event.sender.id);
      return settled
        ? { ok: true }
        : { ok: false, error: { message: "This prompt is no longer pending in this window." } };
    },
  );

  return { externalRuntimeModelService, runWorkbench };
}
