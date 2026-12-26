import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { DirectoryError } from "@cjhyy/code-shell-host/session-v2";
import {
  mobileSessionCommandAuthority,
  SessionOutputIncompleteError,
} from "../mobile-remote/output-recovery-authority.js";
import { getPersistedTrustSync } from "@cjhyy/code-shell-host/project-trust";
import { HostRevokedError } from "./authority.js";

/**
 * A damaged output record is a failure of that Session, never a loss of access:
 * clients drop a revoked Session from every list.
 */
function captureError(error: unknown) {
  return error instanceof SessionOutputIncompleteError
    ? new DirectoryError(-32603, error.message)
    : new HostRevokedError();
}

/** Bind a Session's project and workspace for one Host read or write. */
export async function captureSessionWorkspace(
  { projectId, sessionId }: { projectId: string; sessionId: string },
  requireUnarchived = false,
  directoryRead = false,
) {
  try {
    // Every write requires an unarchived Session; the rest only read.
    const session = await mobileSessionCommandAuthority(
      sessionId,
      requireUnarchived,
      directoryRead,
      !requireUnarchived,
    );
    if ((session.projectId ?? unassignedSessionProject) !== projectId) throw new HostRevokedError();
    return {
      cwd: session.cwd,
      mainRoot: session.mainRoot,
      rootId: session.rootId,
      stamp: session.stamp,
      assertCurrent() {
        try {
          session.assertCurrent();
          if (
            requireUnarchived &&
            projectId !== unassignedSessionProject &&
            getPersistedTrustSync(session.mainRoot) !== "trusted"
          )
            throw new HostRevokedError();
        } catch (error) {
          throw captureError(error);
        }
      },
    };
  } catch (error) {
    throw captureError(error);
  }
}
