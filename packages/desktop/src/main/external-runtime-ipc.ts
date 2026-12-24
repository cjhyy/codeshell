import { startExternalRendererSession } from "./external-runtime-renderer-start.js";
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron";
import type { ExternalRuntimeControl, ExternalRuntimeMirror } from "./external-runtime-control.js";
import { ExternalRuntimeApprovals, settleWindowDecision } from "./external-runtime-approvals.js";
import type { CallShellBusiness } from "../shared/shell-business-contracts.js";
import { createExternalRendererCommands } from "./external-runtime-renderer-commands.js";
import type { ReadExternalRuntimeSessionContext } from "./external-runtime-session-context.js";
import type { ExternalRendererMethod } from "../shared/external-runtime-rpc.js";
import { admitRunThroughHost } from "./run-admission-client.js";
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
  externalRuntimeMirror: Pick<
    ExternalRuntimeMirror,
    "getCwd" | "hasSession" | "captureActiveRun"
  >;
  externalRuntimeApprovals: () => ExternalRuntimeApprovals | null;
}

/** External Agent Runtime (Codex / Claude Code) session routes; ownership comes from the sender. */
export function registerExternalRuntimeIpc(deps: ExternalRuntimeIpcDeps) {
  // The login shell and managed Node directories can be discovered after the utility
  // starts. Only this native adapter supplies the search path to the private route.
  const search = () => ({ searchPath: process.env.PATH ?? "" });
  const externalRuntimeModelService = {
    list: (refresh = false, includeLocal = false, modelKey?: string) =>
      deps.externalRuntimeControl()
        ? deps.callBusiness("external-runtime/models", { ...search(), refresh, includeLocal, ...(modelKey === undefined ? {} : { modelKey }) })
        : Promise.resolve([]),
  };
  ipcMain.handle("externalRuntime:available", () =>
    deps.externalRuntimeControl() ? deps.callBusiness("external-runtime/available", search()) : [],
  );
  ipcMain.handle("externalRuntime:models", (_event, refresh, modelKey) =>
    externalRuntimeModelService.list(refresh === true, true, modelKey),
  );

  const admitRun = admitRunThroughHost(deps.callBusiness);
  const run = createExternalRendererCommands({ ...deps, admitRun });
  const runWorkbench = (
    method: ExternalRendererMethod,
    payload: Record<string, unknown>,
    ownerId: number,
    check: () => void,
    version: 3 = 3,
    draftToken?: string,
  ) =>
    method === "external/start"
      ? startExternalRendererSession(
          deps.externalRuntimeControl(),
          payload,
          ownerId,
          check,
          deps.readSessionContext,
          undefined,
          admitRun,
          version,
          draftToken,
        )
      : run(method, payload, ownerId, check, version);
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
      expectedRunId: options?.expectedRunId,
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
    (event, payload: { requestId?: unknown; approved?: unknown; [key: string]: unknown }) =>
      settleWindowDecision(deps.externalRuntimeApprovals(), payload, event.sender.id)
        ? { ok: true }
        : {
            ok: false,
            error: {
              message: "The prompt could not take this answer.",
              ...(!deps
                .externalRuntimeApprovals()
                ?.pendingAll()
                .some((entry) => entry.requestId === payload?.requestId) && {
                data: { failure: "not_pending" },
              }),
            },
          },
  );

  return { externalRuntimeModelService, runWorkbench };
}
