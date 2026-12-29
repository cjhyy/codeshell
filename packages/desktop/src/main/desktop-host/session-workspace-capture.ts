import type { ExternalProjectTrust } from "../../host/composition/external-project-trust.js";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { DirectoryError } from "@cjhyy/code-shell-host/session-v2";
import {
  mobileSessionCommandAuthority,
  sessionUnavailable,
} from "../mobile-remote/output-recovery-authority.js";
import { getPersistedTrustSync } from "@cjhyy/code-shell-host/project-trust";
import { HostRevokedError } from "./authority.js";

export function watchSessionTrust(externalTrust: ExternalProjectTrust, path: string) {
  const watcher = externalTrust.watch(path);
  const { signal } = watcher.capture();
  return {
    assertCurrent() {
      if (signal.aborted || externalTrust.isChanging(path)) throw new HostRevokedError();
    },
    release: watcher.release,
  };
}

function captureError(error: unknown) {
  const kept = sessionUnavailable(error);
  return kept ? new DirectoryError(kept.code, kept.message) : new HostRevokedError();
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
