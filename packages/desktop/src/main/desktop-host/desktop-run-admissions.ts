import { mobileSessionCommandAuthority } from "../mobile-remote/output-recovery-authority.js";
import { getPersistedTrustSync } from "@cjhyy/code-shell-host/project-trust";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SessionManager, codeShellHome, sessionsRoot } from "@cjhyy/code-shell-core";
import { isQuickChatSessionId } from "@cjhyy/code-shell-core/internal";
import type { openStateStorage } from "@cjhyy/code-shell-core/internal/storage";
import { getProjectStore } from "../project-store.js";
import {
  sessionRunAdmissions,
  type RunAdmissionDeps,
  type RunAdmissionRequest,
} from "./session-run-admission.js";

export function desktopRunAdmissions(
  storage: ReturnType<typeof openStateStorage>,
  hostId: RunAdmissionDeps["hostId"],
  quickChat: NonNullable<RunAdmissionDeps["quickChat"]>,
) {
  async function registeredProject(id: string) {
    const answer = await (
      await storage
    ).request<{ projectId: string | null }>("session-v2/registeredProject", id);
    if (!answer) throw new Error("Session registration is unavailable");
    return answer.projectId;
  }

  // The single place a turn's permission and model are decided, for every sender.
  const runAdmissions = sessionRunAdmissions({
    hostId,
    registeredProject,
    async record(key, rootIds, mainRoot) {
      return (await storage).request("session-v2/sessionRecord", [key, rootIds, mainRoot]);
    },
    async authority(sessionId) {
      const state = new SessionManager().readSessionState(sessionId);
      // A Quick Chat is the one ephemeral Session the directory holds.
      if (
        state &&
        ((state.ephemeral && !isQuickChatSessionId(sessionId)) ||
          state.parentSessionId ||
          state.kind !== "work")
      )
        return "outside";
      // The directory's own archive mark decides; the disk flag is not an access boundary.
      return mobileSessionCommandAuthority(sessionId);
    },
    quickChat,
    exists: (sessionId) => {
      // A failed external start can leave an unconfirmed creation on disk. Only
      // SessionCreation can consume it, with matching provider, origin and nonce.
      if (!existsSync(join(sessionsRoot(), sessionId))) return false;
      const state = new SessionManager().readSessionState(sessionId);
      const proof = state?.sessionV2Creation;
      return !(
        proof &&
        proof.runtime !== "native" &&
        !proof.ready &&
        !state?.runId &&
        !state?.turnCount
      );
    },
    trusted: (mainRoot) => getPersistedTrustSync(mainRoot) === "trusted",
    noRepo: (mainRoot) => getProjectStore().isNoRepoCwd(mainRoot),
    userHome: codeShellHome,
  });
  async function admitLocalRun(request: RunAdmissionRequest) {
    const { admission } = await runAdmissions.admit(request);
    return { admission, assertCurrent: () => runAdmissions.assertCurrent(request, admission) };
  }
  return { runAdmissions, admitLocalRun, registeredProject };
}
