import { mobileSessionCommandAuthority } from "../mobile-remote/output-recovery-authority.js";
import { getPersistedTrustSync } from "@cjhyy/code-shell-host/project-trust";
import { randomUUID } from "node:crypto";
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
  // Only Main can call this after its local confirmation. No mobile RPC
  // accepts an admission, root, version or authorization flag from a viewer.
  async function commitPermission({
    sessionId, admission, mode,
  }: import("../../shared/shell-business-contracts.js").ShellBusinessOperations["session/confirmPermission"]["input"]) {
    const db = await storage;
    const host = await hostId();
    const target = await runAdmissions.permissionTarget(sessionId, admission);
    const result = await db.request<{ kind: string } | null>("session-v2/updateSettings", [
      { hostId: host, sessionId, operationId: randomUUID() },
      { permission: mode },
      { principal: "host:confirmed-mode", rootIds: [target.rootId], cwd: target.mainRoot },
      target.revision,
    ]);
    if (result?.kind !== "committed") throw Error("会话设置已改变，请重新确认。");
    return { host, projectId: target.projectId };
  }
  return { runAdmissions, admitLocalRun, registeredProject, commitPermission };
}
