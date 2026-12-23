import type { IpcRenderer, IpcRendererEvent } from "electron";
import type {
  OutputHistoryRecoveryAcceptance,
  OutputHistoryRecoveryPlan,
  OutputHistoryRecoveryResult,
} from "@cjhyy/code-shell-core";

export interface SessionOutputRecoveryApi {
  onSessionOutputHistoryReset?(listener: (sessionId: string) => void): () => void;
  getSessionOutputRecoveryStatus?(sessionId: string): Promise<{
    projectId: string | null;
    incomplete: boolean;
    blocked: boolean;
    historicalGap: boolean;
  }>;
  getSessionOutputRecoveryPlan?(sessionId: string): Promise<OutputHistoryRecoveryPlan>;
  applySessionOutputRecovery?(
    sessionId: string,
    acceptance: OutputHistoryRecoveryAcceptance,
  ): Promise<OutputHistoryRecoveryResult>;
}

export function createSessionOutputRecoveryApi(
  ipc: Pick<IpcRenderer, "invoke" | "on" | "removeListener">,
) {
  const recoveryPlan = (input: string | { sessionId: string; read: "status" }) =>
    ipc.invoke("sessions:outputRecoveryPlan", input);
  return {
    onSessionOutputHistoryReset(listener: (sessionId: string) => void) {
      const handler = (_event: IpcRendererEvent, payload: { sessionId?: unknown }) => {
        if (typeof payload?.sessionId === "string") listener(payload.sessionId);
      };
      ipc.on("sessions:outputHistoryReset", handler);
      return () => ipc.removeListener("sessions:outputHistoryReset", handler);
    },
    getSessionOutputRecoveryStatus: (sessionId: string) =>
      recoveryPlan({ sessionId, read: "status" }),
    getSessionOutputRecoveryPlan: (sessionId: string) => recoveryPlan(sessionId),
    applySessionOutputRecovery: (sessionId: string, acceptance: OutputHistoryRecoveryAcceptance) =>
      ipc.invoke("sessions:outputRecoveryApply", sessionId, acceptance),
  };
}
